import { afterEach, describe, expect, it, vi } from "vitest";
import type { IRoomEvent } from "matrix-widget-api";

import { THREAD_RECHECK_MS, VotesStore } from "./store";
import type { Connection } from "./widget";

const ROOM = "!room:example.org";
let counter = 0;

function message(sender: string, body: string, ts: number): IRoomEvent {
    return {
        type: "m.room.message",
        sender,
        event_id: `$m${++counter}`,
        room_id: ROOM,
        origin_server_ts: ts,
        content: { msgtype: "m.text", body },
        unsigned: {},
    };
}

function reaction(sender: string, target: string, key: string, ts = 0): IRoomEvent {
    return {
        type: "m.reaction",
        sender,
        event_id: `$r${++counter}`,
        room_id: ROOM,
        origin_server_ts: ts,
        content: { "m.relates_to": { rel_type: "m.annotation", event_id: target, key } },
        unsigned: {},
    };
}

/** Builds a redaction event (top-level `redacts` for room v1–10 by default, or `content.redacts` for v11). */
function redaction(sender: string, redacts: string, inContent = false): IRoomEvent {
    return {
        type: "m.room.redaction",
        sender,
        event_id: `$x${++counter}`,
        room_id: ROOM,
        origin_server_ts: 0,
        content: inContent ? { redacts } : {},
        unsigned: {},
        ...(inContent ? {} : { redacts }),
    } as IRoomEvent;
}

function member(userId: string, displayname: string): IRoomEvent {
    return {
        type: "m.room.member",
        sender: userId,
        state_key: userId,
        event_id: `$s${++counter}`,
        room_id: ROOM,
        origin_server_ts: 0,
        content: { membership: "join", displayname },
        unsigned: {},
    };
}

function fakeConnection(opts: {
    messages?: IRoomEvent[];
    local?: IRoomEvent[];
    /** Reactions only the homeserver has. */
    remote?: IRoomEvent[];
    members?: IRoomEvent[];
    pages?: Array<{ chunk: IRoomEvent[]; nextBatch?: string } | Error>;
}) {
    const listeners = new Set<(e: IRoomEvent) => void>();
    const memberListeners = new Set<(members: IRoomEvent[]) => void>();
    const readReactionsPage = vi.fn();
    // `pages` serves reads for an open message; otherwise return `local` + `remote` reactions.
    const pages = [...(opts.pages ?? [])];
    const known = [...(opts.local ?? []), ...(opts.remote ?? [])];
    readReactionsPage.mockImplementation(async (eventId: string) => {
        const page = store.getSnapshot().selected && pages.shift();
        if (page instanceof Error) throw page;
        return page || { chunk: known.filter((e) => (e.content["m.relates_to"] as { event_id?: string }).event_id === eventId) };
    });
    const connection: Connection = {
        ready: Promise.resolve(),
        readMessages: vi.fn().mockResolvedValue(opts.messages ?? []),
        readLocalReactions: vi.fn().mockResolvedValue(opts.local ?? []),
        readReactionsPage,
        readThreadPage: vi.fn().mockResolvedValue({ chunk: [] }),
        onLiveEvent: (listener) => void listeners.add(listener),
        onMembers: (listener) => {
            memberListeners.add(listener);
            if (opts.members) listener(opts.members);
        },
    };
    return {
        connection,
        readReactionsPage,
        push: (e: IRoomEvent) => {
            if (e.type === "m.reaction") known.push(e);
            listeners.forEach((l) => l(e));
        },
        pushMembers: (...members: IRoomEvent[]) => memberListeners.forEach((l) => l(members)),
    };
}

async function until(check: () => boolean): Promise<void> {
    await vi.waitFor(() => expect(check()).toBe(true));
}

let store: VotesStore;

/** Opens a store on `connection` and waits for the initial check to finish. */
async function open(connection: Connection): Promise<void> {
    store = new VotesStore(connection, []);
    await until(() => store.getSnapshot().phase === "ready" && !store.getSnapshot().checking);
    vi.mocked(connection.readReactionsPage).mockClear?.();
}

afterEach(() => {
    store?.dispose();
    vi.useRealTimers();
});

describe("VotesStore", () => {
    it("lists messages with reactions, most recently reacted first", async () => {
        const older = message("@frodo:example.org", "Mordor or Rivendell?", 100);
        const newer = message("@sam:example.org", "Council of Elrond at 10?", 200);
        const quiet = message("@sam:example.org", "Speak, friend, and enter", 300);
        const { connection } = fakeConnection({
            messages: [quiet, newer, older],
            local: [reaction("@sam:example.org", older.event_id, "🌋", 500), reaction("@frodo:example.org", newer.event_id, "👍", 400)],
            members: [member("@frodo:example.org", "Frodo"), member("@sam:example.org", "Sam")],
        });
        await open(connection);

        const { messages } = store.getSnapshot();
        expect(messages.map((m) => [m.preview, m.senderName, m.localCount])).toEqual([
            ["Mordor or Rivendell?", "Frodo", 1],
            ["Council of Elrond at 10?", "Sam", 1],
        ]);
        expect(messages[0].reactions).toEqual([{ key: "🌋", count: 1 }]);
    });

    it("completes the voter list from the server, deduplicating senders and following pages", async () => {
        const msg = message("@frodo:example.org", "Who shall carry the Ring?", 1);
        const { connection, readReactionsPage } = fakeConnection({
            messages: [msg],
            local: [reaction("@frodo:example.org", msg.event_id, "👍")],
            members: [member("@frodo:example.org", "Frodo"), member("@sam:example.org", "Sam")],
            pages: [
                { chunk: Array.from({ length: 7 }, (_, i) => reaction(`@orc${i}:example.org`, msg.event_id, "👍")), nextBatch: "p2" },
                { chunk: [reaction("@frodo:example.org", msg.event_id, "👍"), reaction("@sam:example.org", msg.event_id, "❤️")] },
            ],
        });
        await open(connection);

        store.select(msg.event_id);
        expect(store.getSnapshot().selected?.status).toBe("loading");
        expect(store.getSnapshot().selected?.total).toBe(1);

        await until(() => store.getSnapshot().selected?.status === "complete");
        expect(readReactionsPage).toHaveBeenCalledTimes(2);
        expect(readReactionsPage).toHaveBeenLastCalledWith(msg.event_id, "p2");
        const detail = store.getSnapshot().selected!;
        expect(detail.groups.map((g) => [g.key, g.count])).toEqual([
            ["👍", 8],
            ["❤️", 1],
        ]);
        expect(detail.groups[1].voters).toEqual([{ userId: "@sam:example.org", name: "Sam" }]);
        expect(detail.groups[0].voters[0]).toEqual({ userId: "@orc0:example.org", name: "@orc0:example.org" });
    });

    it("shows the reactions Element has if the server read fails, and reads again on retry", async () => {
        const msg = message("@frodo:example.org", "Fly, or fight the Balrog?", 1);
        const frodosVote = reaction("@frodo:example.org", msg.event_id, "👍");
        const { connection, readReactionsPage } = fakeConnection({
            messages: [msg],
            local: [frodosVote],
            pages: [
                { chunk: [reaction("@sam:example.org", msg.event_id, "👍")], nextBatch: "p2" },
                new Error("drums in the deep"),
                { chunk: [reaction("@sam:example.org", msg.event_id, "👍")], nextBatch: "p2" },
                { chunk: [reaction("@gandalf:example.org", msg.event_id, "👍"), frodosVote] },
            ],
        });
        await open(connection);
        store.select(msg.event_id);
        await until(() => store.getSnapshot().selected?.status === "error");
        expect(store.getSnapshot().selected?.total).toBe(1);

        store.refresh();
        await until(() => store.getSnapshot().selected?.status === "complete");
        expect(readReactionsPage).toHaveBeenCalledTimes(4);
        expect(store.getSnapshot().selected?.total).toBe(3);
    });

    it("counts the reactions Element leaves out, and lists messages it has none for", async () => {
        const partial = message("@frodo:example.org", "They're taking the hobbits to Isengard!", 1);
        const hidden = message("@frodo:example.org", "What is behind the Doors of Durin?", 2);
        const { connection } = fakeConnection({
            messages: [hidden, partial],
            local: [reaction("@sam:example.org", partial.event_id, "👍", 5)],
            remote: [
                reaction("@gandalf:example.org", partial.event_id, "👍", 4),
                reaction("@gandalf:example.org", hidden.event_id, "👍", 3),
            ],
        });
        await open(connection);
        expect(store.getSnapshot().messages.map((m) => [m.preview, m.localCount])).toEqual([
            ["They're taking the hobbits to Isengard!", 2],
            ["What is behind the Doors of Durin?", 1],
        ]);
    });

    it("looks again for messages Element loads later and for reads that failed", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const early = message("@frodo:example.org", "First breakfast", 2);
        const late = message("@frodo:example.org", "Second breakfast", 1);
        const { connection, readReactionsPage } = fakeConnection({
            messages: [early],
            remote: [early, late].map((m) => reaction("@sam:example.org", m.event_id, "👍", 1)),
        });
        vi.mocked(connection.readThreadPage).mockRejectedValueOnce(new Error("429"));
        store = new VotesStore(connection, [1000, 1000]);
        const shown = (): string[] => store.getSnapshot().messages.map((m) => m.preview);
        await vi.waitFor(() => expect(shown()).toEqual(["First breakfast"]));
        await vi.waitFor(() => expect(store.getSnapshot().checkFailed).toBe(true));

        vi.mocked(connection.readMessages).mockResolvedValue([early, late]);
        await vi.advanceTimersByTimeAsync(1000);
        await vi.waitFor(() => expect(shown()).toHaveLength(2));
        expect(store.getSnapshot().checking).toBe(true);
        await vi.advanceTimersByTimeAsync(1000);
        await vi.waitFor(() => expect(store.getSnapshot().checking).toBe(false));
        expect(store.getSnapshot().checkFailed).toBe(false);
        // Each message's reactions once, and the failed thread read again.
        expect(readReactionsPage).toHaveBeenCalledTimes(2);
        expect(connection.readThreadPage).toHaveBeenCalledTimes(3);
    });

    it("starts over on Refresh, without going on with the check that was running", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { connection } = fakeConnection({ messages: [message("@frodo:example.org", "What about elevenses?", 1)] });
        store = new VotesStore(connection, [1000]);
        await vi.waitFor(() => expect(store.getSnapshot().checking).toBe(true));
        await vi.advanceTimersByTimeAsync(500);
        store.refresh();
        await vi.advanceTimersByTimeAsync(5000);
        await vi.waitFor(() => expect(store.getSnapshot().checking).toBe(false));
        // At the start, on Refresh, and once more after it.
        expect(connection.readMessages).toHaveBeenCalledTimes(3);
    });

    it("says when a check failed, until one succeeds", async () => {
        const msg = message("@frodo:example.org", "The beacons are lit! Who answers?", 1);
        const { connection } = fakeConnection({ messages: [msg] });
        vi.mocked(connection.readThreadPage).mockRejectedValueOnce(new Error("429"));
        await open(connection);
        expect(store.getSnapshot().checkFailed).toBe(true);
        store.refresh();
        await until(() => !store.getSnapshot().checking && !store.getSnapshot().checkFailed);
    });

    it("does not let the first check overwrite the list of a message opened meanwhile", async () => {
        const msg = message("@frodo:example.org", "Do we simply walk into Mordor?", 1);
        const old = reaction("@sam:example.org", msg.event_id, "👍", 5);
        let finish!: () => void;
        const { connection } = fakeConnection({ messages: [msg], local: [old] });
        vi.mocked(connection.readReactionsPage)
            .mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve({ chunk: [old] }))))
            .mockResolvedValueOnce({ chunk: [] });
        store = new VotesStore(connection, []);
        await vi.waitFor(() => expect(finish).toBeDefined());
        store.select(msg.event_id);
        await until(() => store.getSnapshot().selected?.status === "complete");
        finish();
        await until(() => !store.getSnapshot().checking);
        expect(store.getSnapshot().selected?.total).toBe(0);
    });

    it("checks the 50 most recent messages only", async () => {
        const many = Array.from({ length: 60 }, (_, i) => message("@frodo:example.org", `Orc count: ${i}`, i));
        const { connection } = fakeConnection({
            messages: many,
            remote: many.map((m) => reaction("@sam:example.org", m.event_id, "👍", 1)),
        });
        await open(connection);
        expect(store.getSnapshot().messages).toHaveLength(50);
        expect(store.getSnapshot().messages.some((m) => m.preview === "Orc count: 9")).toBe(false);
    });

    it("applies live reactions while open", async () => {
        const msg = message("@frodo:example.org", "Boil them, mash them, or stick them in a stew?", 1);
        const { connection, push } = fakeConnection({ messages: [msg], local: [] });
        await open(connection);
        expect(store.getSnapshot().messages).toHaveLength(0);

        push(reaction("@sam:example.org", msg.event_id, "👍", 5));
        push(reaction("@gandalf:example.org", msg.event_id, "👍", 6));
        push(reaction("@gandalf:example.org", msg.event_id, "❤️", 7));
        expect(store.getSnapshot().messages[0]?.reactions).toEqual([
            { key: "👍", count: 2 },
            { key: "❤️", count: 1 },
        ]);

        store.select(msg.event_id);
        await until(() => store.getSnapshot().selected?.status === "complete");
        expect(store.getSnapshot().selected?.total).toBe(3);
    });

    it.each([
        ["top-level redacts (room v1–10)", false],
        ["content.redacts (room v11)", true],
    ])("removes a reaction when its redaction arrives, %s", async (_label, inContent) => {
        const msg = message("@frodo:example.org", "Cast it into the fire?", 1);
        const samsVote = reaction("@sam:example.org", msg.event_id, "👍", 5);
        const { connection, push } = fakeConnection({
            messages: [msg],
            local: [samsVote],
            // The server still has it on the first fetch.
            pages: [{ chunk: [samsVote] }],
        });
        await open(connection);
        store.select(msg.event_id);
        await until(() => store.getSnapshot().selected?.status === "complete");
        expect(store.getSnapshot().selected?.total).toBe(1);

        // Sam changes his vote: removes 👍, adds 👎.
        push(redaction("@sam:example.org", samsVote.event_id, inContent));
        push(reaction("@sam:example.org", msg.event_id, "👎", 6));

        const detail = store.getSnapshot().selected!;
        expect(detail.groups.map((g) => [g.key, g.voters.map((v) => v.userId)])).toEqual([
            ["👎", ["@sam:example.org"]],
        ]);
        expect(store.getSnapshot().messages[0]?.reactions).toEqual([{ key: "👎", count: 1 }]);
    });

    it("drops a message from the list when the message itself is deleted", async () => {
        const msg = message("@frodo:example.org", "Fly, you fools!", 1);
        const { connection, push } = fakeConnection({
            messages: [msg],
            local: [reaction("@sam:example.org", msg.event_id, "👍")],
        });
        await open(connection);
        expect(store.getSnapshot().messages).toHaveLength(1);

        push(redaction("@frodo:example.org", msg.event_id));
        expect(store.getSnapshot().messages).toHaveLength(0);
    });

    it("refresh drops reactions removed in the meantime", async () => {
        const msg = message("@frodo:example.org", "My precious, or not?", 1);
        const samsVote = reaction("@sam:example.org", msg.event_id, "👍", 5);
        const gandalfsVote = reaction("@gandalf:example.org", msg.event_id, "👍", 6);
        const { connection } = fakeConnection({
            messages: [msg],
            local: [samsVote, gandalfsVote],
            pages: [{ chunk: [gandalfsVote] }],
            members: [member("@sam:example.org", "Sam")],
        });
        await open(connection);
        expect(store.getSnapshot().messages[0]?.localCount).toBe(2);

        // Element now returns Sam's reaction with its content stripped.
        vi.mocked(connection.readLocalReactions).mockResolvedValue([
            { ...samsVote, content: {} },
            gandalfsVote,
        ]);
        store.refresh();
        await until(() => store.getSnapshot().messages[0]?.localCount === 1);

        store.select(msg.event_id);
        await until(() => store.getSnapshot().selected?.status === "complete");
        expect(store.getSnapshot().selected?.groups[0].voters).toEqual([
            { userId: "@gandalf:example.org", name: "@gandalf:example.org" },
        ]);
    });

    it("shows names as Element sends them, and keeps the name of someone who leaves", async () => {
        const msg = message("@frodo:example.org", "Who is Strider?", 1);
        const { connection, pushMembers } = fakeConnection({
            messages: [msg],
            local: [reaction("@sam:example.org", msg.event_id, "👍", 5)],
        });
        await open(connection);
        store.select(msg.event_id);
        const name = (): string | undefined => store.getSnapshot().selected?.groups[0]?.voters[0]?.name;
        expect(name()).toBe("@sam:example.org");

        pushMembers(member("@frodo:example.org", "Frodo"), member("@sam:example.org", "Sam"));
        expect(name()).toBe("Sam");
        expect(store.getSnapshot().messages[0]?.senderName).toBe("Frodo");
        pushMembers(member("@sam:example.org", "Samwise"));
        expect(name()).toBe("Samwise");
        pushMembers({ ...member("@sam:example.org", ""), content: { membership: "leave" } });
        expect(name()).toBe("Samwise");
        pushMembers({ ...member("@sam:example.org", ""), content: { membership: "join" } });
        expect(name()).toBe("@sam:example.org");
    });

    it("drops a vote the homeserver no longer has, but keeps one that arrived during the read", async () => {
        const msg = message("@frodo:example.org", "Is it secret? Is it safe?", 1);
        let finish!: () => void;
        const { connection, push } = fakeConnection({
            messages: [msg],
            local: [reaction("@sam:example.org", msg.event_id, "👍", 5)],
        });
        await open(connection);
        vi.mocked(connection.readReactionsPage).mockImplementationOnce(
            () => new Promise((resolve) => (finish = () => resolve({ chunk: [] }))),
        );
        store.select(msg.event_id);
        await vi.waitFor(() => expect(finish).toBeDefined());
        push(reaction("@gandalf:example.org", msg.event_id, "👍", 6));
        finish();
        await until(() => store.getSnapshot().selected?.status === "complete");
        expect(store.getSnapshot().selected?.groups[0].voters.map((v) => v.userId)).toEqual(["@gandalf:example.org"]);
    });

    it("ignores a failed read of the same message once it is read again", async () => {
        const msg = message("@frodo:example.org", "Shall the Balrog pass?", 1);
        let fail!: () => void;
        const { connection } = fakeConnection({
            messages: [msg],
            local: [reaction("@sam:example.org", msg.event_id, "👍", 5)],
        });
        await open(connection);
        vi.mocked(connection.readReactionsPage).mockImplementationOnce(
            () => new Promise((_resolve, reject) => (fail = () => reject(new Error("a wizard is never late")))),
        );
        store.select(msg.event_id);
        await vi.waitFor(() => expect(fail).toBeDefined());
        store.back();
        store.select(msg.event_id);
        await until(() => store.getSnapshot().selected?.status === "complete");
        fail();
        await new Promise((r) => setTimeout(r, 0));
        expect(store.getSnapshot().selected?.status).toBe("complete");
    });

    it.each([{}, 5, ["👍"], "", null])("ignores a reaction whose emoji is %j", async (key) => {
        const msg = message("@frodo:example.org", "What has it got in its pocketses?", 1);
        const { connection } = fakeConnection({
            messages: [msg],
            local: [reaction("@sam:example.org", msg.event_id, key as string)],
        });
        await open(connection);
        expect(store.getSnapshot().messages).toHaveLength(0);
    });

    it("does not bring back a reaction removed while it was being read", async () => {
        const msg = message("@frodo:example.org", "There and back again?", 1);
        const sam = reaction("@sam:example.org", msg.event_id, "👍");
        let finish!: () => void;
        const { connection, push } = fakeConnection({ messages: [msg], local: [sam] });
        await open(connection);
        vi.mocked(connection.readReactionsPage).mockImplementationOnce(
            () => new Promise((resolve) => (finish = () => resolve({ chunk: [sam] }))),
        );
        store.select(msg.event_id);
        await vi.waitFor(() => expect(finish).toBeDefined());
        push(redaction("@sam:example.org", sam.event_id));
        finish();
        await until(() => store.getSnapshot().selected?.status === "complete");
        expect(store.getSnapshot().selected?.total).toBe(0);
    });

    it("lists a message posted after the widget opened once it gets a reaction, and ignores edits", async () => {
        const { connection, push } = fakeConnection({});
        await open(connection);

        const msg = message("@frodo:example.org", "Share the load?", 10);
        push(msg);
        const edit = message("@frodo:example.org", "* Share the load, Mr. Frodo?", 11);
        edit.content = { ...edit.content, "m.relates_to": { rel_type: "m.replace", event_id: msg.event_id } };
        push(edit);
        push(reaction("@sam:example.org", msg.event_id, "👍", 12));
        push(reaction("@sam:example.org", edit.event_id, "👍", 13));
        expect(store.getSnapshot().messages.map((m) => m.preview)).toEqual(["Share the load?"]);
    });

    it("says so when it cannot start", async () => {
        const { connection } = fakeConnection({});
        vi.mocked(connection.readMessages).mockRejectedValue(new Error("You cannot pass!"));
        store = new VotesStore(connection, []);
        await until(() => store.getSnapshot().phase === "failed");
        expect(store.getSnapshot().error).toBe("You cannot pass!");
    });

    it("ignores stale pages after switching messages", async () => {
        const a = message("@frodo:example.org", "The Road goes ever on and on", 1);
        const b = message("@frodo:example.org", "Not all those who wander are lost", 2);
        const onB = reaction("@legolas:example.org", b.event_id, "👍");
        let resolveFirst!: (v: { chunk: IRoomEvent[] }) => void;
        const readReactionsPage = vi
            .fn()
            .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
            .mockResolvedValue({ chunk: [onB] });
        const { connection } = fakeConnection({
            messages: [a, b],
            local: [reaction("@legolas:example.org", a.event_id, "👍"), onB],
        });
        await open(connection);
        connection.readReactionsPage = readReactionsPage;

        store.select(a.event_id);
        store.select(b.event_id);
        await until(() => store.getSnapshot().selected?.status === "complete");
        resolveFirst({ chunk: [reaction("@boromir:example.org", a.event_id, "👍")] });
        await new Promise((r) => setTimeout(r, 0));

        expect(store.getSnapshot().selected?.eventId).toBe(b.event_id);
        expect(store.getSnapshot().selected?.total).toBe(1);
    });
});

function threadReply(sender: string, rootId: string, body: string, ts: number): IRoomEvent {
    const reply = message(sender, body, ts);
    reply.content = { ...reply.content, "m.relates_to": { rel_type: "m.thread", event_id: rootId } };
    return reply;
}

/** Fake homeserver for threads with mutable replies and reactions maps. */
function threadServer(connection: Connection) {
    const replies = new Map<string, IRoomEvent[]>();
    const reactions = new Map<string, IRoomEvent[]>();
    connection.readThreadPage = vi.fn(async (rootId: string) => ({ chunk: [...(replies.get(rootId) ?? [])].reverse() }));
    connection.readReactionsPage = vi.fn(async (eventId: string) => ({ chunk: [...(reactions.get(eventId) ?? [])] }));
    return { replies, reactions };
}

describe("VotesStore threads", () => {
    /** A room with one thread: "What about second breakfast?" with replies Lembas (2 votes) and Po-tay-toes (none). */
    function breakfastThread() {
        const root = message("@sam:example.org", "What about second breakfast?", 50);
        const fake = fakeConnection({ messages: [root], members: [member("@gandalf:example.org", "Gandalf")] });
        const server = threadServer(fake.connection);
        const lembas = threadReply("@merry:example.org", root.event_id, "Lembas", 60);
        const potatoes = threadReply("@pippin:example.org", root.event_id, "Po-tay-toes", 70);
        server.replies.set(root.event_id, [lembas, potatoes]);
        server.reactions.set(lembas.event_id, [
            reaction("@gandalf:example.org", lembas.event_id, "👍"),
            reaction("@aragorn:example.org", lembas.event_id, "👍"),
        ]);
        return { ...fake, server, root, lembas, potatoes };
    }

    it("finds threads by asking the server, even when Element's copy has no thread summary", async () => {
        const voted = message("@frodo:example.org", "You have my sword", 100);
        const root = message("@sam:example.org", "map-of-mordor.png", 50);
        const gandalfsVote = reaction("@gandalf:example.org", voted.event_id, "👍", 500);
        const { connection } = fakeConnection({
            messages: [voted, root],
            local: [gandalfsVote],
        });
        const server = threadServer(connection);
        server.reactions.set(voted.event_id, [gandalfsVote]);
        server.replies.set(root.event_id, [
            threadReply("@merry:example.org", root.event_id, "And my bow!", 800),
            threadReply("@pippin:example.org", root.event_id, "And my axe!", 900),
        ]);
        await open(connection);

        // Most recent activity first: the thread's latest reply is newer than the reaction.
        expect(store.getSnapshot().messages.map((m) => [m.preview, m.threadReplies])).toEqual([
            ["map-of-mordor.png", 2],
            ["You have my sword", 0],
        ]);
    });

    it("goes from a message's voters to its thread, to a reply's voters, and back the same way", async () => {
        const { connection, root, lembas } = breakfastThread();
        await open(connection);

        store.select(root.event_id);
        await until(() => store.getSnapshot().selected?.status === "complete");
        expect(store.getSnapshot().selected?.message?.threadReplies).toBe(2);

        store.openThread(root.event_id);
        await until(() => store.getSnapshot().thread?.status === "complete");
        expect(store.getSnapshot().selected).toBeNull();
        expect(store.getSnapshot().thread?.replies.map((r) => [r.preview, r.reactions])).toEqual([
            ["Lembas", [{ key: "👍", count: 2 }]],
            ["Po-tay-toes", []],
        ]);

        store.select(lembas.event_id);
        expect(store.getSnapshot().selected).toMatchObject({ status: "complete", total: 2 });
        expect(store.getSnapshot().selected?.groups[0].voters.map((v) => v.name)).toEqual(["@aragorn:example.org", "Gandalf"]);

        store.back();
        expect(store.getSnapshot().selected).toBeNull();
        expect(store.getSnapshot().thread?.rootId).toBe(root.event_id);
        store.back();
        expect(store.getSnapshot().thread).toBeNull();
        expect(store.getSnapshot().selected?.eventId).toBe(root.event_id);
        store.back();
        expect(store.getSnapshot().selected).toBeNull();
    });

    it("goes from the list straight to a thread, to a reply's voters, and back the same way", async () => {
        const { connection, root, lembas } = breakfastThread();
        await open(connection);

        store.openThread(root.event_id);
        await until(() => store.getSnapshot().thread?.status === "complete");
        expect(store.getSnapshot().thread?.fromList).toBe(true);
        store.select(lembas.event_id);
        store.back();
        expect(store.getSnapshot().thread?.rootId).toBe(root.event_id);
        store.back();
        expect(store.getSnapshot()).toMatchObject({ thread: null, selected: null });
    });

    it("reads the thread again every 2 minutes, dropping removed reactions and deleted replies", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { connection, server, root, lembas, potatoes } = breakfastThread();
        await open(connection);
        store.select(root.event_id);
        store.openThread(root.event_id);
        await vi.waitFor(() => expect(store.getSnapshot().thread?.replies[0]?.localCount).toBe(2));

        // Both votes are removed and Po-tay-toes is deleted without Element forwarding live events.
        server.reactions.set(lembas.event_id, []);
        server.replies.set(root.event_id, [lembas, { ...potatoes, content: {} }]);
        await vi.advanceTimersByTimeAsync(THREAD_RECHECK_MS);
        await vi.waitFor(() =>
            expect(store.getSnapshot().thread?.replies.map((r) => [r.preview, r.localCount])).toEqual([["Lembas", 0]]),
        );
    });

    it("stops reading the thread when it is closed or the store disposed", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const { connection, root } = breakfastThread();
        store = new VotesStore(connection, []);
        await vi.waitFor(() => expect(store.getSnapshot().messages).toHaveLength(1));
        await vi.waitFor(() => expect(store.getSnapshot().checking).toBe(false));
        vi.mocked(connection.readThreadPage).mockClear();
        store.select(root.event_id);
        store.openThread(root.event_id);
        await vi.waitFor(() => expect(store.getSnapshot().thread?.status).toBe("complete"));
        expect(connection.readThreadPage).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(THREAD_RECHECK_MS);
        expect(connection.readThreadPage).toHaveBeenCalledTimes(2);

        store.back();
        await vi.advanceTimersByTimeAsync(THREAD_RECHECK_MS * 3);
        expect(connection.readThreadPage).toHaveBeenCalledTimes(2);

        store.openThread(root.event_id);
        await vi.waitFor(() => expect(connection.readThreadPage).toHaveBeenCalledTimes(3));
        store.dispose();
        await vi.advanceTimersByTimeAsync(THREAD_RECHECK_MS * 3);
        expect(connection.readThreadPage).toHaveBeenCalledTimes(3);
    });
});
