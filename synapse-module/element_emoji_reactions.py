# Copyright 2026 Keli Fancher
# SPDX-License-Identifier: Apache-2.0

"""Synapse module that adds the Emoji Reactions widget to every room, ready to open.

Adds the widget to new rooms (and existing rooms when enabled) and pre-records local members'
consent so Element skips its "Continue" prompt.

Put this file on Synapse's Python path and add this to homeserver.yaml:

    modules:
      - module: element_emoji_reactions.ElementEmojiReactions
        config:
          widget_url: "https://reactions.example.org/"   # where the widget is hosted
          add_to_existing_rooms: false             # true: existing rooms too

See DEPLOYMENT.md for full setup instructions. Written against Synapse 1.165.0; uses the public
module API except in the three places marked SYNAPSE INTERNALS below.
"""

import json
import logging
import math
from collections.abc import Mapping
from urllib.parse import urlsplit

from synapse.module_api import EventBase, LoggingTransaction, ModuleApi, Requester, StateMap
from synapse.module_api.errors import ConfigError

logger = logging.getLogger(__name__)

# Room state type for widgets, and room account data storing allowed widget event IDs ({event_id: True}).
WIDGETS = "im.vector.modular.widgets"
ALLOWED_WIDGETS = "im.vector.setting.allowed_widgets"

CREATE = "m.room.create"
MEMBER = "m.room.member"
POWER_LEVELS = "m.room.power_levels"
TOMBSTONE = "m.room.tombstone"

# Element ties permission approvals to STATE_KEY; changing it after rollout re-prompts everyone.
WIDGET_NAME = "Emoji Reactions"
STATE_KEY = "emoji-reactions"
# Element substitutes each $... template when loading the widget.
WIDGET_QUERY = (
    "?roomId=$matrix_room_id"
    "&theme=$org.matrix.msc2873.client_theme"
    "&lang=$org.matrix.msc2873.client_language"
)

# Delay after startup before scanning existing rooms.
STARTUP_DELAY_MS = 30_000


def level_to_add_widget(levels: Mapping) -> int:
    """Power level required to add a widget under `levels`."""
    return levels.get("events", {}).get(WIDGETS, levels.get("state_default", 50))


def level_of(user_id: str, levels: Mapping) -> int:
    """Power level of `user_id` under `levels`."""
    return levels.get("users", {}).get(user_id, levels.get("users_default", 0))


def as_number(level: object, default: int) -> int:
    """Parses a power level as an int, falling back to `default` (pre-v10 rooms may store strings like "50")."""
    try:
        return int(level)  # type: ignore[call-overload]
    except (TypeError, ValueError):
        return default


def new_room_gets_widget(request: dict, creator: str) -> bool:
    """Returns whether to add the widget during room creation.

    Synapse rejects room creation if the creator lacks permission for any initial state event.
    Because the request can specify custom power levels, only add the widget when the creator
    clearly has permission; when in doubt, skip it and let `add_to_existing_rooms` handle it later.
    """
    if (request.get("creation_content") or {}).get("type"):
        return False  # e.g. a space or video room
    if request.get("is_direct"):
        return False

    # Synapse defaults to creator=100 and state_default=50.
    levels = {"users": {creator: 100}, **(request.get("power_level_content_override") or {})}
    for event in request.get("initial_state") or []:
        if event.get("type") == POWER_LEVELS and not event.get("state_key"):
            levels = event["content"]  # explicit power levels replace the defaults and override

    has, needs = level_of(creator, levels), level_to_add_widget(levels)
    # Treat non-int values (such as "100" or bool) as uncertain.
    return type(has) is int and type(needs) is int and has >= needs


def power_in_room(user_id: str, create: EventBase, levels: Mapping | None) -> float:
    """Returns a member's effective power level in an existing room per Matrix rules."""
    version = str(create.content.get("room_version", "1"))
    if version.isdecimal() and int(version) >= 12:
        # Room version 12+ gives creators unlimited power without listing them in power_levels.
        if user_id == create.sender or user_id in (create.content.get("additional_creators") or []):
            return math.inf
    if levels is None:
        return 100 if user_id == create.sender else 0  # no power_levels event: creator only
    return as_number(level_of(user_id, levels), 0)


def pick_sender(members: list[str], state: StateMap[EventBase]) -> str | None:
    """Picks the highest-power member able to add widgets, or None if none qualify."""
    create = state[(CREATE, "")]
    power_levels = state.get((POWER_LEVELS, ""))
    levels = power_levels.content if power_levels else None

    best = max(members, key=lambda user_id: power_in_room(user_id, create, levels))
    if power_in_room(best, create, levels) >= as_number(level_to_add_widget(levels or {}), 50):
        return best
    return None


def with_widget_allowed(allowed: Mapping | None, widget_event_id: str) -> dict | None:
    """Returns updated allowed-widgets data with `widget_event_id` enabled, or None if unchanged.

    Preserves other widgets and any existing entry for `widget_event_id`, including `False`
    (which Element writes when a user revokes permissions).
    """
    if allowed and widget_event_id in allowed:
        return None
    return {**(allowed or {}), widget_event_id: True}


def is_plain_address(url: object) -> bool:
    """Returns whether `url` is a plain HTTPS origin/path with no query, fragment, or `.html` file.

    HTTP is allowed only for localhost/127.0.0.1 (for local testing); browsers block remote HTTP
    inside Element.
    """
    if not isinstance(url, str) or url != url.strip() or "?" in url or "#" in url:
        return False
    try:
        parts = urlsplit(url)
        host = parts.hostname
    except ValueError:
        return False
    if parts.path.rstrip("/").lower().endswith(".html"):
        return False  # reject explicit .html filenames; the module appends the query to the base path
    if parts.scheme == "http":
        return host in ("localhost", "127.0.0.1")
    return parts.scheme == "https" and bool(host)


class ElementEmojiReactions:
    def __init__(self, config: dict, api: ModuleApi):
        self._api = api
        self._url = config["widget_url"]

        api.register_third_party_rules_callbacks(on_create_room=self.on_create_room)
        # With workers, Synapse delivers events to every process; only run these on the
        # background-tasks process.
        if api.should_run_background_tasks():
            api.register_third_party_rules_callbacks(on_new_event=self.on_new_event)
            if config["add_to_existing_rooms"]:
                api.delayed_background_call(STARTUP_DELAY_MS, self.add_to_existing_rooms)
        logger.info("element_emoji_reactions: loaded, widget at %s", self._url)

    @staticmethod
    def parse_config(config: dict) -> dict:
        """Validates config at startup and builds the full widget URL."""
        unknown = set(config) - {"widget_url", "add_to_existing_rooms"}
        if unknown:
            raise ConfigError(f"element_emoji_reactions: unknown setting {', '.join(sorted(unknown))}")
        url = config.get("widget_url")
        if not is_plain_address(url):
            raise ConfigError(
                "element_emoji_reactions: widget_url must be the widget's https address, such as"
                " https://reactions.example.org/, with nothing after it"
            )
        add_to_existing_rooms = config.get("add_to_existing_rooms", False)
        if not isinstance(add_to_existing_rooms, bool):
            raise ConfigError(
                "element_emoji_reactions: add_to_existing_rooms must be true or false, without quotes"
            )
        return {
            "widget_url": url.rstrip("/") + "/" + WIDGET_QUERY,
            "add_to_existing_rooms": add_to_existing_rooms,
        }

    def _widget_event(self, creator: str) -> dict:
        """Builds the widget state event Element expects, attributed to `creator`."""
        return {
            "type": WIDGETS,
            "state_key": STATE_KEY,
            "content": {
                "type": "m.custom",
                "url": self._url,
                "name": WIDGET_NAME,
                "creatorUserId": creator,
                "data": {},
            },
        }

    async def on_create_room(
        self, requester: Requester, request_content: dict, is_requester_admin: bool
    ) -> None:
        """Adds the widget to a new room's initial state before Synapse creates it.

        Any uncaught exception aborts room creation, so errors are logged and swallowed,
        creating the room without the widget.
        """
        try:
            creator = requester.user.to_string()
            if new_room_gets_widget(request_content, creator):
                request_content.setdefault("initial_state", []).append(self._widget_event(creator))
        except Exception:
            logger.exception("element_emoji_reactions: left the widget out of a new room")

    async def on_new_event(self, event: EventBase, state_events: StateMap[EventBase]) -> None:
        """Pre-answers Element's "Continue" prompt when relevant room events occur.

        Handles two cases: a local user joining a room with the widget, or the widget being
        added to a room (covering all local members already joined).
        """
        if event.type not in (MEMBER, WIDGETS):
            return
        widget = state_events.get((WIDGETS, STATE_KEY))
        if widget is None or widget.content.get("url") != self._url:
            return  # no widget here, or its address was changed

        if event.type == MEMBER:
            members = [event]
        elif event.event_id == widget.event_id:
            members = [e for (event_type, _), e in state_events.items() if event_type == MEMBER]
        else:
            return  # unrelated widget event

        joined = [m.state_key for m in members if m.content.get("membership") == "join"]
        local = [user_id for user_id in joined if self._api.is_mine(user_id)]
        await self._allow_widget(local, event.room_id, widget.event_id)

    async def add_to_existing_rooms(self) -> None:
        """Adds the widget once after startup to eligible rooms that never had it.

        Re-sending the widget would create a new event ID and re-trigger Element's "Continue"
        prompt. Rooms that already have the widget, or had it removed (leaving an empty state
        entry), are left untouched, making repeated runs idempotent.
        """
        try:
            rooms = await self._local_members_by_room()
        except Exception:
            logger.exception("element_emoji_reactions: could not list the existing rooms")
            return

        added, errors, unreachable = 0, 0, []
        for room_id, members in rooms.items():
            try:
                state = await self._api.get_room_state(
                    room_id, [(CREATE, ""), (POWER_LEVELS, ""), (TOMBSTONE, ""), (WIDGETS, None)]
                )
                widget = state.get((WIDGETS, STATE_KEY))
                if widget is None and await self._wants_widget(room_id, members, state):
                    sender = pick_sender(members, state)
                    if sender is None:
                        unreachable.append(room_id)
                        continue
                    widget = await self._api.create_and_send_event_into_room(
                        {**self._widget_event(sender), "room_id": room_id, "sender": sender}
                    )
                    added += 1
                if widget is not None and widget.content.get("url") == self._url:
                    await self._allow_widget(members, room_id, widget.event_id)
            except Exception:
                logger.exception("element_emoji_reactions: could not handle room %s", room_id)
                errors += 1

        logger.info(
            "element_emoji_reactions: added the widget to %d existing rooms, with %d errors", added, errors
        )
        if unreachable:
            logger.warning(
                "element_emoji_reactions: no local member may add widgets in %d rooms: %s",
                len(unreachable),
                ", ".join(unreachable),
            )

    async def _wants_widget(
        self, room_id: str, members: list[str], state: StateMap[EventBase]
    ) -> bool:
        """Returns whether an existing room without this widget should receive it."""
        if state[(CREATE, "")].content.get("type"):
            return False  # e.g. a space or video room
        if (TOMBSTONE, "") in state:
            return False  # replaced by a room upgrade
        widgets = [e for (event_type, _), e in state.items() if event_type == WIDGETS]
        if any(widget.content.get("url") == self._url for widget in widgets):
            return False  # already added manually under another state key
        return not await self._is_direct_chat(room_id, members)

    async def _is_direct_chat(self, room_id: str, members: list[str]) -> bool:
        """Returns whether the room is marked as a direct chat or was created as one.

        Checks each local member's `m.direct` account data ({other_user: [room_ids]}) and
        whether any invitation in the room set `is_direct: True`.
        """
        for user_id in members:
            direct = await self._api.account_data_manager.get_global(user_id, "m.direct") or {}
            # Account data is user-controlled; Synapse also passes JSON lists as tuples.
            if any(isinstance(rooms, (list, tuple)) and room_id in rooms for rooms in direct.values()):
                return True
        return any(content.get("is_direct") is True for content in await self._direct_invitations(room_id))

    async def _direct_invitations(self, room_id: str) -> list[dict]:
        """Returns the content of every invitation ever sent in the room that mentions `is_direct`.

        SYNAPSE INTERNALS: accepted invitations are no longer in current room state, so this
        queries `room_memberships` and `event_json`. If a Synapse upgrade changes these tables,
        affected rooms fail and are logged as errors.
        """

        def read(txn: LoggingTransaction) -> list[tuple[str]]:
            txn.execute(
                "SELECT event_json.json FROM room_memberships"
                " INNER JOIN event_json ON event_json.event_id = room_memberships.event_id"
                " WHERE room_memberships.room_id = ? AND room_memberships.membership = 'invite'"
                " AND event_json.json LIKE ?",
                (room_id, '%"is_direct"%'),
            )
            return txn.fetchall()

        rows = await self._api.run_db_interaction("element_emoji_reactions_invitations", read)
        return [json.loads(event)["content"] for (event,) in rows]

    async def _local_members_by_room(self) -> dict[str, list[str]]:
        """Returns `{room_id: [local_user_ids]}` for all rooms with joined local users.

        SYNAPSE INTERNALS: the module API cannot list rooms, so this queries
        `local_current_membership`. If a Synapse upgrade renames it, `add_to_existing_rooms`
        logs an error and does nothing.
        """

        def read(txn: LoggingTransaction) -> list[tuple[str, str]]:
            txn.execute(
                "SELECT room_id, user_id FROM local_current_membership WHERE membership = 'join'"
            )
            return txn.fetchall()

        rooms: dict[str, list[str]] = {}
        for room_id, user_id in await self._api.run_db_interaction("element_emoji_reactions_rooms", read):
            rooms.setdefault(room_id, []).append(user_id)
        return rooms

    async def _allow_widget(self, user_ids: list[str], room_id: str, widget_event_id: str) -> None:
        """Records widget consent for `user_ids` in `room_id`, matching Element's "Continue".

        SYNAPSE INTERNALS: consent is stored in room account data, which the public module API
        does not expose. This uses the private `ModuleApi._hs` to reach the store and the handler that
        Synapse's own client API uses. If a Synapse upgrade renames any of them, errors are logged and
        members see "Continue" again; nothing else breaks.
        """
        if not user_ids:
            return
        try:
            hs = self._api._hs
            read = hs.get_datastores().main.get_account_data_for_room_and_type
            write = hs.get_account_data_handler().add_account_data_to_room
        except Exception:
            logger.exception("element_emoji_reactions: could not allow the widget in %s", room_id)
            return

        for user_id in user_ids:
            try:
                allowed = with_widget_allowed(await read(user_id, room_id, ALLOWED_WIDGETS), widget_event_id)
                if allowed is not None:
                    await write(user_id, room_id, ALLOWED_WIDGETS, allowed)
            except Exception:
                logger.exception(
                    "element_emoji_reactions: could not allow the widget for %s in %s", user_id, room_id
                )
