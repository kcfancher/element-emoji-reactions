"""Tests for element_emoji_reactions.py (requires only Python 3.10+):

    python3 -m unittest discover -s synapse-module

Uses a fake ModuleApi in place of Synapse, so these tests verify module logic rather than
real Synapse integration.
"""

import itertools
import json
import sys
import types
import unittest

# Stub Synapse imports so the module loads without Synapse installed.
_module_api = types.ModuleType("synapse.module_api")
_module_api.EventBase = _module_api.LoggingTransaction = _module_api.ModuleApi = object
_module_api.Requester = object
_module_api.StateMap = dict
_errors = types.ModuleType("synapse.module_api.errors")
_errors.ConfigError = type("ConfigError", (Exception,), {})
sys.modules.update(
    {
        "synapse": types.ModuleType("synapse"),
        "synapse.module_api": _module_api,
        "synapse.module_api.errors": _errors,
    }
)

import element_emoji_reactions as module_file  # noqa: E402 (must follow stubs above)

ADDRESS = "https://reactions.example.org/"
URL = ADDRESS + module_file.WIDGET_QUERY
ROOM = "!room:example.org"
FRODO, SAM, MERRY = "@frodo:example.org", "@sam:example.org", "@merry:example.org"
REMOTE = "@pippin:elsewhere.example"

_event_ids = itertools.count(1)


class Event:
    """Minimal room event with the attributes the module reads."""

    def __init__(self, type, state_key, content, sender=FRODO, room_id=ROOM):
        self.type, self.state_key, self.content = type, state_key, content
        self.sender, self.room_id = sender, room_id
        self.event_id = f"$event{next(_event_ids)}"


def create(sender=FRODO, **content):
    return Event(module_file.CREATE, "", {"room_version": "11", **content}, sender)


def power_levels(**content):
    return Event(module_file.POWER_LEVELS, "", content)


def member(user_id, membership="join"):
    return Event(module_file.MEMBER, user_id, {"membership": membership}, user_id)


def widget(url=URL, state_key="emoji-reactions", sender=FRODO):
    content = {"type": "m.custom", "url": url, "name": "Emoji Reactions"} if url else {}
    return Event(module_file.WIDGETS, state_key, content, sender)


def state_of(*events):
    return {(event.type, event.state_key): event for event in events}


class FakeApi:
    """Fake Synapse ModuleApi, including the internals used by `_allow_widget`."""

    def __init__(self, runs_background_tasks=True):
        self.runs_background_tasks = runs_background_tasks
        self.callbacks = {}
        self.delayed = []
        self.rooms = {}  # room_id -> {(type, state_key): Event}
        self.local_members = []  # (room_id, user_id) rows from local_current_membership
        self.invitations = {}  # room_id -> [invitation content dicts]
        self.direct = {}  # user_id -> m.direct account data
        self.allowed = {}  # (user_id, room_id) -> allowed widgets map
        self.sent = []
        self.refuse_sends = False
        self.refuse_consent_for = ()
        self.account_data_manager = self
        self._hs = self

    # Public module API.
    def register_third_party_rules_callbacks(self, **callbacks):
        self.callbacks.update(callbacks)

    def should_run_background_tasks(self):
        return self.runs_background_tasks

    def delayed_background_call(self, msec, f):
        self.delayed.append(f)

    def is_mine(self, user_id):
        return user_id.endswith(":example.org")

    async def get_room_state(self, room_id, event_filter):
        wanted = {(etype, key) for etype, key in event_filter}
        return {
            (etype, key): event
            for (etype, key), event in self.rooms[room_id].items()
            if (etype, key) in wanted or (etype, None) in wanted
        }

    async def create_and_send_event_into_room(self, event_dict):
        if self.refuse_sends:
            raise RuntimeError("Synapse refused the event")
        self.sent.append(event_dict)
        event = Event(
            event_dict["type"],
            event_dict["state_key"],
            event_dict["content"],
            event_dict["sender"],
            event_dict["room_id"],
        )
        self.rooms[event.room_id][(event.type, event.state_key)] = event
        return event

    async def run_db_interaction(self, desc, func):
        result = []

        def execute(sql, parameters=()):
            if "local_current_membership" in sql:
                result.extend(self.local_members)
            else:
                room_id, _ = parameters
                for content in self.invitations.get(room_id, []):
                    result.append((json.dumps({"content": content}),))

        return func(types.SimpleNamespace(execute=execute, fetchall=lambda: result))

    async def get_global(self, user_id, data_type):
        return self.direct.get(user_id) if data_type == "m.direct" else None

    # Synapse internals.
    def get_datastores(self):
        return types.SimpleNamespace(main=self)

    def get_account_data_handler(self):
        return self

    async def get_account_data_for_room_and_type(self, user_id, room_id, data_type):
        return self.allowed.get((user_id, room_id))

    async def add_account_data_to_room(self, user_id, room_id, data_type, content):
        if user_id in self.refuse_consent_for:
            raise RuntimeError("Synapse refused the account data")
        assert data_type == module_file.ALLOWED_WIDGETS
        self.allowed[(user_id, room_id)] = content

    # Test helpers.
    def add_room(self, room_id, *events, members=(FRODO,)):
        self.rooms[room_id] = state_of(*events)
        self.local_members += [(room_id, user_id) for user_id in members]


def make_module(api=None, **config):
    api = api or FakeApi()
    config = module_file.ElementEmojiReactions.parse_config({"widget_url": ADDRESS, **config})
    return module_file.ElementEmojiReactions(config, api), api


class ConfigTest(unittest.TestCase):
    def test_the_widget_url_must_be_a_plain_address(self):
        for config in (
            {},
            {"widget_url": ""},
            {"widget_url": 5},
            {"widget_url": "reactions.example.org"},
            {"widget_url": URL},
            {"widget_url": ADDRESS + "#top"},
            {"widget_url": ADDRESS + " "},
            {"widget_url": ADDRESS + "index.HTML/"},
            {"widget_url": "https://"},
            {"widget_url": "https://["},
            {"widget_url": "http://reactions.example.org/"},
        ):
            with self.assertRaises(module_file.ConfigError):
                module_file.ElementEmojiReactions.parse_config(config)

    def test_http_is_accepted_on_the_same_computer_only(self):
        for address in ("http://127.0.0.1:5175/", "http://localhost:5175/"):
            config = module_file.ElementEmojiReactions.parse_config({"widget_url": address})
            self.assertEqual(config["widget_url"], address + module_file.WIDGET_QUERY)
        with self.assertRaises(module_file.ConfigError):
            module_file.ElementEmojiReactions.parse_config({"widget_url": "http://localhost.example.org/"})

    def test_misspelled_settings_are_refused(self):
        with self.assertRaises(module_file.ConfigError):
            module_file.ElementEmojiReactions.parse_config({"widget_url": ADDRESS, "add_to_existing_room": True})

    def test_add_to_existing_rooms_must_be_a_boolean(self):
        for value in ("true", "false", 1, None):
            with self.assertRaises(module_file.ConfigError):
                module_file.ElementEmojiReactions.parse_config({"widget_url": ADDRESS, "add_to_existing_rooms": value})

    def test_the_query_is_added_with_or_without_a_trailing_slash(self):
        for address in ("https://reactions.example.org", ADDRESS):
            self.assertEqual(
                module_file.ElementEmojiReactions.parse_config({"widget_url": address}),
                {"widget_url": URL, "add_to_existing_rooms": False},
            )

    def test_existing_rooms_are_only_handled_when_asked(self):
        _, api = make_module()
        self.assertEqual(set(api.callbacks), {"on_create_room", "on_new_event"})
        self.assertEqual(api.delayed, [])

        module, api = make_module(add_to_existing_rooms=True)
        self.assertEqual(api.delayed, [module.add_to_existing_rooms])

    def test_a_worker_without_background_tasks_only_handles_new_rooms(self):
        _, api = make_module(FakeApi(runs_background_tasks=False), add_to_existing_rooms=True)
        self.assertEqual(set(api.callbacks), {"on_create_room"})
        self.assertEqual(api.delayed, [])


class NewRoomTest(unittest.IsolatedAsyncioTestCase):
    async def create_room(self, request, **config):
        """Runs `on_create_room` and returns any widget events it added."""
        module, _ = make_module(**config)
        requester = types.SimpleNamespace(user=types.SimpleNamespace(to_string=lambda: FRODO))
        await module.on_create_room(requester, request, False)
        initial_state = request.get("initial_state")
        if not isinstance(initial_state, list):
            return []
        return [e for e in initial_state if isinstance(e, dict) and e.get("type") == module_file.WIDGETS]

    async def test_a_new_room_gets_the_widget(self):
        self.assertEqual(
            await self.create_room({"name": "Bag End"}),
            [
                {
                    "type": "im.vector.modular.widgets",
                    "state_key": "emoji-reactions",
                    "content": {
                        "type": "m.custom",
                        "url": URL,
                        "name": "Emoji Reactions",
                        "creatorUserId": FRODO,
                        "data": {},
                    },
                }
            ],
        )

    async def test_the_rest_of_the_initial_state_is_kept(self):
        encryption = {"type": "m.room.encryption", "state_key": "", "content": {"algorithm": "x"}}
        request = {"initial_state": [encryption]}
        self.assertEqual(len(await self.create_room(request)), 1)
        self.assertEqual(request["initial_state"][0], encryption)

    async def test_a_room_as_element_creates_it_gets_the_widget(self):
        request = {
            "preset": "private_chat",
            "power_level_content_override": {"events": {"m.room.name": 50, "org.matrix.msc3401.call.member": 0}},
            "initial_state": [{"type": "m.room.guest_access", "state_key": "", "content": {}}],
        }
        self.assertEqual(len(await self.create_room(request)), 1)

    async def test_direct_chats_are_left_out(self):
        self.assertEqual(await self.create_room({"is_direct": True}), [])

    async def test_spaces_and_video_rooms_are_left_out(self):
        for room_type in ("m.space", "io.element.video"):
            self.assertEqual(await self.create_room({"creation_content": {"type": room_type}}), [])

    async def test_power_levels_that_allow_the_creator_are_fine(self):
        for override in (
            {"state_default": 100},
            {"events": {module_file.WIDGETS: 100}},
            {"users": {FRODO: 50, SAM: 100}},
        ):
            request = {"power_level_content_override": override}
            self.assertEqual(len(await self.create_room(request)), 1, override)

    async def test_power_levels_that_stop_the_creator_leave_the_widget_out(self):
        for override in (
            {"users": {FRODO: 40}},
            {"users": {SAM: 100}},  # as in room version 12, where the creator is not listed
            {"state_default": 101},
            {"events": {module_file.WIDGETS: 101}},
            {"users": {FRODO: "100"}},  # not plain numbers: in doubt
            {"users": {FRODO: "90"}, "state_default": "100"},
            {"users": {FRODO: True}, "state_default": False},
        ):
            request = {"power_level_content_override": override}
            self.assertEqual(await self.create_room(request), [], override)

    async def test_power_levels_in_the_initial_state_replace_the_default(self):
        def request(content):
            return {"initial_state": [{"type": module_file.POWER_LEVELS, "content": content}]}

        self.assertEqual(await self.create_room(request({})), [])
        self.assertEqual(await self.create_room(request({"users": {FRODO: 40}})), [])
        self.assertEqual(len(await self.create_room(request({"users": {FRODO: 100}}))), 1)
        # They win over power_level_content_override, as in Synapse.
        both = {**request({}), "power_level_content_override": {"users": {FRODO: 100}}}
        self.assertEqual(await self.create_room(both), [])

    async def test_a_malformed_request_never_stops_room_creation(self):
        for request in (
            {"initial_state": None},
            {"initial_state": {}},
            {"initial_state": "text"},
            {"initial_state": 5},
            {"initial_state": ["text", 5, None]},
            {"initial_state": [{"type": module_file.POWER_LEVELS}]},
            {"initial_state": [{"type": module_file.POWER_LEVELS, "content": "text"}]},
            {"creation_content": "text"},
            {"power_level_content_override": "text"},
            {"power_level_content_override": [1]},
            {"power_level_content_override": {"users": None}},
            {"power_level_content_override": {"events": [1]}},
        ):
            with self.assertLogs("element_emoji_reactions", "ERROR"):
                self.assertEqual(await self.create_room(request), [], request)

    async def test_empty_optional_fields_are_fine(self):
        request = {"creation_content": None, "power_level_content_override": None}
        self.assertEqual(len(await self.create_room(request)), 1)

    async def test_a_broken_requester_never_stops_room_creation(self):
        module, _ = make_module()
        request = {}
        with self.assertLogs("element_emoji_reactions", "ERROR"):
            await module.on_create_room(None, request, False)
        self.assertEqual(request, {})


class SenderTest(unittest.TestCase):
    def test_the_member_with_the_most_power_is_picked(self):
        state = state_of(create(), power_levels(users={FRODO: 50, SAM: 100}))
        self.assertEqual(module_file.pick_sender([FRODO, SAM, MERRY], state), SAM)

    def test_nobody_is_picked_when_nobody_has_enough_power(self):
        state = state_of(create(), power_levels(users={FRODO: 40, REMOTE: 100}))
        self.assertIsNone(module_file.pick_sender([FRODO, SAM], state))

    def test_the_room_can_ask_for_more_or_less_than_the_default(self):
        strict = state_of(create(), power_levels(users={FRODO: 50}, events={module_file.WIDGETS: 100}))
        self.assertIsNone(module_file.pick_sender([FRODO], strict))
        relaxed = state_of(create(), power_levels(state_default=0))
        self.assertEqual(module_file.pick_sender([SAM], relaxed), SAM)

    def test_before_version_12_a_creator_only_has_the_listed_power(self):
        state = state_of(create(FRODO), power_levels(users={SAM: 100}))
        self.assertEqual(module_file.pick_sender([FRODO, SAM], state), SAM)
        self.assertIsNone(module_file.pick_sender([FRODO], state))

    def test_from_version_12_creators_have_unlimited_power(self):
        state = state_of(
            create(FRODO, room_version="12", additional_creators=[MERRY]),
            power_levels(users={SAM: 100}),
        )
        self.assertEqual(module_file.pick_sender([SAM, FRODO], state), FRODO)
        self.assertEqual(module_file.pick_sender([SAM, MERRY], state), MERRY)
        self.assertEqual(module_file.pick_sender([SAM], state), SAM)

    def test_an_unknown_room_version_gives_creators_nothing_extra(self):
        for version in ("org.example.custom", "²", "", None, 12.5):
            state = state_of(create(FRODO, room_version=version), power_levels(users={}))
            self.assertIsNone(module_file.pick_sender([FRODO], state), version)

    def test_without_power_levels_only_the_creator_has_power(self):
        state = state_of(create(FRODO))
        self.assertEqual(module_file.pick_sender([SAM, FRODO], state), FRODO)
        self.assertIsNone(module_file.pick_sender([SAM], state))


class ConsentTest(unittest.TestCase):
    def test_the_widget_is_added_to_an_empty_record(self):
        self.assertEqual(module_file.with_widget_allowed(None, "$w"), {"$w": True})
        self.assertEqual(module_file.with_widget_allowed({}, "$w"), {"$w": True})

    def test_entries_for_other_widgets_are_kept(self):
        existing = {"$other": True, "$revoked": False}
        self.assertEqual(
            module_file.with_widget_allowed(existing, "$w"),
            {"$other": True, "$revoked": False, "$w": True},
        )
        self.assertEqual(existing, {"$other": True, "$revoked": False})

    def test_an_existing_answer_is_left_alone(self):
        self.assertIsNone(module_file.with_widget_allowed({"$w": True}, "$w"))
        self.assertIsNone(module_file.with_widget_allowed({"$w": False}, "$w"))


class NewEventTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_local_user_joining_a_room_with_the_widget_is_allowed_it(self):
        module, api = make_module()
        votes, joined = widget(), member(SAM)
        await module.on_new_event(joined, state_of(votes, joined))
        self.assertEqual(api.allowed, {(SAM, ROOM): {votes.event_id: True}})

    async def test_other_membership_changes_do_nothing(self):
        module, api = make_module()
        votes = widget()
        for event in (member(REMOTE), member(SAM, "invite"), member(SAM, "leave")):
            await module.on_new_event(event, state_of(votes, event))
        self.assertEqual(api.allowed, {})

    async def test_nothing_happens_in_a_room_without_the_widget(self):
        module, api = make_module()
        for other in ([], [widget(url=None)], [widget(url="https://elsewhere.example/")]):
            joined = member(SAM)
            await module.on_new_event(joined, state_of(joined, *other))
        self.assertEqual(api.allowed, {})

    async def test_adding_the_widget_allows_it_for_the_local_members_in_the_room(self):
        module, api = make_module()
        votes = widget()
        state = state_of(votes, member(FRODO), member(SAM), member(REMOTE), member(MERRY, "invite"))
        await module.on_new_event(votes, state)
        self.assertEqual(
            api.allowed,
            {(FRODO, ROOM): {votes.event_id: True}, (SAM, ROOM): {votes.event_id: True}},
        )

    async def test_other_events_do_nothing(self):
        module, api = make_module()
        votes, other = widget(), widget(state_key="another-widget")
        state = state_of(votes, other, member(FRODO))
        await module.on_new_event(other, state)
        await module.on_new_event(Event("m.room.message", None, {"body": "Speak, friend, and enter"}), state)
        self.assertEqual(api.allowed, {})

    async def test_a_users_other_widgets_and_own_answer_are_kept(self):
        module, api = make_module()
        votes = widget()
        api.allowed[(FRODO, ROOM)] = {"$other": True}
        api.allowed[(SAM, ROOM)] = {votes.event_id: False}
        await module.on_new_event(votes, state_of(votes, member(FRODO), member(SAM)))
        self.assertEqual(api.allowed[(FRODO, ROOM)], {"$other": True, votes.event_id: True})
        self.assertEqual(api.allowed[(SAM, ROOM)], {votes.event_id: False})


    async def test_changed_synapse_internals_are_logged_once(self):
        module, api = make_module()
        del api._hs
        added = widget()
        with self.assertLogs("element_emoji_reactions", "ERROR") as logs:
            await module.on_new_event(added, state_of(added, member(FRODO), member(SAM)))
        self.assertEqual(len(logs.output), 1)

    async def test_one_members_failure_is_logged_and_the_others_still_handled(self):
        module, api = make_module()
        api.refuse_consent_for = (FRODO,)
        added = widget()
        with self.assertLogs("element_emoji_reactions", "ERROR") as logs:
            await module.on_new_event(added, state_of(added, member(FRODO), member(SAM)))
        self.assertIn(f"could not allow the widget for {FRODO} in {ROOM}", logs.output[0])
        self.assertEqual(api.allowed, {(SAM, ROOM): {added.event_id: True}})


class ExistingRoomsTest(unittest.IsolatedAsyncioTestCase):
    async def test_a_room_gets_the_widget_from_its_most_powerful_local_member(self):
        module, api = make_module()
        api.add_room(ROOM, create(), power_levels(users={FRODO: 50, SAM: 100}), members=(FRODO, SAM))
        with self.assertLogs("element_emoji_reactions", "INFO") as logs:
            await module.add_to_existing_rooms()

        self.assertEqual(
            api.sent,
            [
                {
                    "type": "im.vector.modular.widgets",
                    "state_key": "emoji-reactions",
                    "room_id": ROOM,
                    "sender": SAM,
                    "content": {
                        "type": "m.custom",
                        "url": URL,
                        "name": "Emoji Reactions",
                        "creatorUserId": SAM,
                        "data": {},
                    },
                }
            ],
        )
        event_id = api.rooms[ROOM][(module_file.WIDGETS, "emoji-reactions")].event_id
        self.assertEqual(
            api.allowed, {(FRODO, ROOM): {event_id: True}, (SAM, ROOM): {event_id: True}}
        )
        self.assertIn("added the widget to 1 existing rooms, with 0 errors", logs.output[-1])

    async def test_running_it_again_changes_nothing(self):
        module, api = make_module()
        api.add_room(ROOM, create(), power_levels(users={FRODO: 100}))
        await module.add_to_existing_rooms()
        allowed = dict(api.allowed)
        await module.add_to_existing_rooms()
        self.assertEqual(len(api.sent), 1)
        self.assertEqual(api.allowed, allowed)

    async def test_a_removed_widget_is_not_put_back(self):
        module, api = make_module()
        api.add_room(ROOM, create(), power_levels(users={FRODO: 100}), widget(url=None))
        await module.add_to_existing_rooms()
        self.assertEqual((api.sent, api.allowed), ([], {}))

    async def test_a_room_that_has_the_widget_only_gets_its_members_allowed(self):
        module, api = make_module()
        votes = widget()
        api.add_room(ROOM, create(), votes, members=(FRODO, SAM))
        await module.add_to_existing_rooms()
        self.assertEqual(api.sent, [])
        self.assertEqual(
            api.allowed,
            {(FRODO, ROOM): {votes.event_id: True}, (SAM, ROOM): {votes.event_id: True}},
        )

    async def test_a_widget_pointing_elsewhere_is_left_alone(self):
        module, api = make_module()
        api.add_room(ROOM, create(), power_levels(users={FRODO: 100}), widget(url="https://old.example/"))
        await module.add_to_existing_rooms()
        self.assertEqual((api.sent, api.allowed), ([], {}))

    async def test_a_widget_added_by_hand_is_not_doubled(self):
        module, api = make_module()
        by_hand = widget(state_key="!room_@frodo_1700000000000")
        api.add_room(ROOM, create(), power_levels(users={FRODO: 100}), by_hand)
        await module.add_to_existing_rooms()
        self.assertEqual((api.sent, api.allowed), ([], {}))

    async def test_spaces_replaced_rooms_and_direct_chats_are_left_out(self):
        module, api = make_module()
        admin = power_levels(users={FRODO: 100})
        api.add_room("!space:example.org", create(type="m.space"), admin)
        api.add_room("!old:example.org", create(), admin, Event(module_file.TOMBSTONE, "", {}))
        api.add_room("!direct:example.org", create(), admin, members=(SAM, FRODO))
        api.direct[FRODO] = {REMOTE: ["!other:example.org"], SAM: ["!direct:example.org"]}
        await module.add_to_existing_rooms()
        self.assertEqual(api.sent, [])

    async def test_a_room_created_as_a_direct_chat_is_left_out(self):
        module, api = make_module()
        api.add_room(ROOM, create(), power_levels(users={FRODO: 100}), members=(FRODO, SAM))
        api.invitations[ROOM] = [{"membership": "invite"}, {"membership": "invite", "is_direct": True}]
        await module.add_to_existing_rooms()
        self.assertEqual(api.sent, [])

    async def test_ordinary_invitations_do_not_make_a_direct_chat(self):
        module, api = make_module()
        api.add_room(ROOM, create(), power_levels(users={FRODO: 100}), members=(FRODO, SAM))
        api.invitations[ROOM] = [{"membership": "invite"}, {"membership": "invite", "is_direct": False}]
        await module.add_to_existing_rooms()
        self.assertEqual(len(api.sent), 1)

    async def test_malformed_direct_chat_lists_are_ignored(self):
        module, api = make_module()
        api.add_room(ROOM, create(), power_levels(users={FRODO: 100}))
        api.direct[FRODO] = {SAM: None, MERRY: 5, REMOTE: "text"}
        await module.add_to_existing_rooms()
        self.assertEqual([event["room_id"] for event in api.sent], [ROOM])

    async def test_power_levels_stored_as_text_are_understood(self):
        module, api = make_module()
        levels = power_levels(users={FRODO: "100", SAM: 9}, state_default="50")
        api.add_room(ROOM, create(room_version="6"), levels, members=(SAM, FRODO))
        await module.add_to_existing_rooms()
        self.assertEqual([event["sender"] for event in api.sent], [FRODO])

    async def test_a_room_list_that_cannot_be_read_is_logged(self):
        module, api = make_module()

        async def fail(desc, func):
            raise RuntimeError("no such table")

        api.run_db_interaction = fail
        with self.assertLogs("element_emoji_reactions", "ERROR") as logs:
            await module.add_to_existing_rooms()
        self.assertIn("could not list the existing rooms", logs.output[0])

    async def test_rooms_nobody_local_may_change_are_listed(self):
        module, api = make_module()
        api.add_room("!theirs:elsewhere.example", create(REMOTE), power_levels(users={REMOTE: 100}))
        api.add_room(ROOM, create(), power_levels(users={FRODO: 100}))
        with self.assertLogs("element_emoji_reactions", "WARNING") as logs:
            await module.add_to_existing_rooms()
        self.assertEqual([event["room_id"] for event in api.sent], [ROOM])
        self.assertIn(
            "no local member may add widgets in 1 rooms: !theirs:elsewhere.example", logs.output[-1]
        )

    async def test_a_room_that_fails_is_logged_and_the_others_still_handled(self):
        module, api = make_module()
        api.add_room("!broken:example.org", power_levels(users={FRODO: 100}))  # no create event
        api.add_room(ROOM, create(), power_levels(users={FRODO: 100}))
        with self.assertLogs("element_emoji_reactions", "INFO") as logs:
            await module.add_to_existing_rooms()
        self.assertEqual([event["room_id"] for event in api.sent], [ROOM])
        self.assertIn("ERROR:element_emoji_reactions:element_emoji_reactions: could not handle room !broken", logs.output[0])
        self.assertIn("added the widget to 1 existing rooms, with 1 errors", logs.output[-1])

    async def test_a_send_that_synapse_refuses_is_logged(self):
        module, api = make_module()
        api.add_room(ROOM, create(), power_levels(users={FRODO: 100}))
        api.refuse_sends = True
        with self.assertLogs("element_emoji_reactions", "INFO") as logs:
            await module.add_to_existing_rooms()
        self.assertIn(f"could not handle room {ROOM}", logs.output[0])
        self.assertIn("added the widget to 0 existing rooms, with 1 errors", logs.output[-1])
        self.assertEqual(api.allowed, {})

    async def test_a_version_12_room_gets_the_widget_from_its_creator(self):
        module, api = make_module()
        api.add_room(ROOM, create(SAM, room_version="12"), power_levels(users={}), members=(FRODO, SAM))
        await module.add_to_existing_rooms()
        self.assertEqual([event["sender"] for event in api.sent], [SAM])


if __name__ == "__main__":
    unittest.main()
