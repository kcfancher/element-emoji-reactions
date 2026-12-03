import {
    EventDirection,
    WidgetApi,
    WidgetApiToWidgetAction,
    WidgetEventCapability,
    type IRoomEvent,
    type ISendEventToWidgetActionRequest,
    type IThemeChangeActionRequest,
    type IUpdateStateToWidgetActionRequest,
} from "matrix-widget-api";

export const MESSAGE = "m.room.message";
export const REACTION = "m.reaction";
export const REDACTION = "m.room.redaction";
const MEMBER = "m.room.member";
export const ANNOTATION = "m.annotation";
export const THREAD = "m.thread";

/** How long to wait for Element's initial handshake before reloading. */
const CONNECT_RETRY_MS = 4_000;
/** Page size for `/relations` (Synapse's default is much smaller). */
const PAGE_SIZE = 100;

/** Subset of the widget API used here; abstracted so the store and UI can be tested with fakes. */
export interface Connection {
    /** Resolves once Element grants capabilities and the API is ready. */
    ready: Promise<void>;
    /** Recent messages Element already has loaded for the room, newest first. */
    readMessages(limit: number): Promise<IRoomEvent[]>;
    /** Recent reactions Element already has loaded for the room. */
    readLocalReactions(limit: number): Promise<IRoomEvent[]>;
    /** Fetches one page of reactions to an event from the homeserver. */
    readReactionsPage(eventId: string, from?: string): Promise<Page>;
    /** Fetches one page of replies in a thread from the homeserver, newest first. */
    readThreadPage(rootId: string, from?: string): Promise<Page>;
    /**
     * Subscribes to live messages, reactions, and redactions from Element. A removed reaction
     * arrives as an `m.room.redaction` pointing to it. Element 1.12.33+ also sends thread replies;
     * older versions send only the main timeline.
     */
    onLiveEvent(listener: (event: IRoomEvent) => void): void;
    /**
     * Subscribes to room membership state. Element sends the full state once ready, then updates.
     * Subscribe before `ready` to avoid missing the initial snapshot.
     */
    onMembers(listener: (members: IRoomEvent[]) => void): void;
}

export interface Page {
    chunk: IRoomEvent[];
    nextBatch?: string;
}

export interface ConnectOptions {
    /**
     * Room ID from Element's `$matrix_room_id` URL template. When set, events from other rooms
     * are filtered out (or rejected on relations reads).
     */
    roomId?: string | null;
    /** Called with Element's theme name when the user changes themes. */
    onTheme?: (name: string) => void;
}

/**
 * Computes the target origin for widget API `postMessage` calls.
 *
 * Element appends `parentUrl` to the widget URL: an `https:` origin on the web, or the custom
 * `vector://vector` scheme in Element Desktop. Some URL parsers report a custom scheme's origin
 * as the string `"null"`, which `postMessage` rejects, so fall back to `"*"`. Without an explicit
 * origin, `matrix-widget-api` posts to a null target and drops every message ("Request timed out").
 */
export function clientOrigin(parentUrl: string | null): string {
    if (!parentUrl) return "*";
    try {
        const origin = new URL(parentUrl).origin;
        return origin && origin !== "null" ? origin : "*";
    } catch {
        return "*";
    }
}

/** Connects to the embedding Element client via the widget API. */
export function connect(widgetId: string, parentUrl: string | null, options: ConnectOptions = {}): Connection {
    const { roomId, onTheme } = options;
    // Element reads from whichever room the user is viewing (normally this room, since a room
    // widget only runs while its room is open). Verify the room ID here without asking for a
    // cross-room capability.
    const inRoom = (event: IRoomEvent): boolean => !roomId || !event.room_id || event.room_id === roomId;
    const onlyInRoom = (events: IRoomEvent[]): IRoomEvent[] => events.filter(inRoom);

    const api = new WidgetApi(widgetId, clientOrigin(parentUrl));
    api.requestCapabilities([
        WidgetEventCapability.forRoomEvent(EventDirection.Receive, MESSAGE).raw,
        WidgetEventCapability.forRoomEvent(EventDirection.Receive, REACTION).raw,
        // Needed to detect removed reactions while the widget is open.
        WidgetEventCapability.forRoomEvent(EventDirection.Receive, REDACTION).raw,
        WidgetEventCapability.forStateEvent(EventDirection.Receive, MEMBER).raw,
    ]);
    // Relations reads have no capability of their own; Element filters them using the receive
    // capabilities above (`m.reaction` and `m.room.message`).

    const listeners = new Set<(event: IRoomEvent) => void>();
    api.on(`action:${WidgetApiToWidgetAction.SendEvent}`, (ev: CustomEvent<ISendEventToWidgetActionRequest>) => {
        ev.preventDefault();
        api.transport.reply(ev.detail, {});
        const event = ev.detail.data;
        if ((event.type === MESSAGE || event.type === REACTION || event.type === REDACTION) && inRoom(event)) {
            for (const listener of listeners) listener(event);
        }
    });

    // Full room state arrives only via UpdateState; readRoomEvents returns only state changes in
    // Element's loaded timeline.
    const memberListeners = new Set<(members: IRoomEvent[]) => void>();
    api.on(`action:${WidgetApiToWidgetAction.UpdateState}`, (ev: CustomEvent<IUpdateStateToWidgetActionRequest>) => {
        ev.preventDefault();
        api.transport.reply(ev.detail, {});
        const members = onlyInRoom(ev.detail.data.state).filter((event) => event.type === MEMBER);
        if (members.length > 0) for (const listener of memberListeners) listener(members);
    });

    api.on(`action:${WidgetApiToWidgetAction.ThemeChange}`, (ev: CustomEvent<IThemeChangeActionRequest>) => {
        ev.preventDefault();
        api.transport.reply(ev.detail, {});
        const name = (ev.detail.data as { name?: unknown }).name;
        if (typeof name === "string") onTheme?.(name);
    });

    const ready = new Promise<void>((resolve) => api.once("ready", () => resolve()));
    api.start();

    // Element initiates the handshake when the iframe finishes loading. After a reload, Element
    // can start listening too late and miss the load event, so keep reloading until it responds.
    const retry = setInterval(() => {
        if (document.readyState === "complete" && document.visibilityState === "visible") window.location.reload();
    }, CONNECT_RETRY_MS);
    api.once(`action:${WidgetApiToWidgetAction.Capabilities}`, () => clearInterval(retry));

    const readRelations = async (eventId: string, relType: string, eventType: string, from?: string): Promise<Page> => {
        const result = await api.readEventRelations(eventId, undefined, relType, eventType, PAGE_SIZE, from);
        if (!result.chunk.every(inRoom)) throw new Error("Element returned events from a different room");
        return { chunk: result.chunk, nextBatch: result.next_batch };
    };

    return {
        ready,
        readMessages: async (limit) => onlyInRoom(await api.readRoomEvents(MESSAGE, limit)),
        readLocalReactions: async (limit) => onlyInRoom(await api.readRoomEvents(REACTION, limit)),
        readReactionsPage: (eventId, from) => readRelations(eventId, ANNOTATION, REACTION, from),
        readThreadPage: (rootId, from) => readRelations(rootId, THREAD, MESSAGE, from),
        onLiveEvent: (listener) => void listeners.add(listener),
        onMembers: (listener) => void memberListeners.add(listener),
    };
}
