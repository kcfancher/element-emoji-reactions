import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IRoomEvent } from "matrix-widget-api";

import { App } from "./App";
import { setLanguage } from "./i18n";
import { VotesStore } from "./store";
import type { Connection } from "./widget";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROOM = "!room:example.org";
const msg: IRoomEvent = {
    type: "m.room.message",
    sender: "@frodo:example.org",
    event_id: "$msg",
    room_id: ROOM,
    origin_server_ts: 1,
    content: { msgtype: "m.text", body: "Mordor or Rivendell?" },
    unsigned: {},
};
const vote = (sender: string, key: string): IRoomEvent => ({
    type: "m.reaction",
    sender,
    event_id: `$r-${sender}-${key}`,
    room_id: ROOM,
    origin_server_ts: 2,
    content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$msg", key } },
    unsigned: {},
});

// Thread root with no reactions of its own, and one reacted reply.
const root: IRoomEvent = {
    ...msg,
    event_id: "$root",
    origin_server_ts: 10,
    content: { msgtype: "m.text", body: "What about second breakfast?" },
};
const reply: IRoomEvent = {
    ...msg,
    sender: "@merry:example.org",
    event_id: "$reply",
    origin_server_ts: 11,
    content: { msgtype: "m.text", body: "Lembas?", "m.relates_to": { rel_type: "m.thread", event_id: "$root" } },
};
const replyVote: IRoomEvent = {
    ...vote("@pippin:example.org", "🍞"),
    content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$reply", key: "🍞" } },
};

function fakeConnection(withThread = false): Connection {
    return {
        ready: Promise.resolve(),
        readMessages: vi.fn().mockResolvedValue(withThread ? [root, msg] : [msg]),
        readLocalReactions: vi.fn().mockResolvedValue([vote("@sam:example.org", "🌋")]),
        readReactionsPage: vi.fn(async (eventId: string) => ({
            chunk: eventId === "$reply" ? [replyVote] : eventId === "$msg" ? [vote("@sam:example.org", "🌋")] : [],
        })),
        readThreadPage: vi.fn(async (rootId: string) => ({ chunk: rootId === "$root" ? [reply] : [] })),
        onLiveEvent: () => {},
        onMembers: () => {},
    };
}

let container: HTMLDivElement;
let reactRoot: Root;
let store: VotesStore | undefined;

beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    store?.dispose();
    container.remove();
    setLanguage("en");
});

async function render(withThread = false): Promise<void> {
    store = new VotesStore(fakeConnection(withThread), []);
    await act(async () => reactRoot.render(<App store={store!} />));
    await vi.waitFor(() => expect(container.querySelector(".message")).not.toBeNull());
    await vi.waitFor(() => expect(container.querySelector(".subtitle")?.textContent).not.toContain("Checking"));
}

const button = (text: string): HTMLButtonElement =>
    [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;

describe("App", () => {
    it("opens a message and closes it with Escape", async () => {
        await render();
        await act(async () => container.querySelector<HTMLButtonElement>(".message")!.click());
        await vi.waitFor(() => expect(container.querySelector(".voter")?.textContent).toContain("@sam:example.org"));
        expect(document.activeElement).toBe(button("Back"));

        await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
        expect(container.querySelector(".voter")).toBeNull();
        expect(container.querySelector(".message")).not.toBeNull();
    });

    it("lists voters under a heading per emoji", async () => {
        await render();
        await act(async () => container.querySelector<HTMLButtonElement>(".message")!.click());
        await vi.waitFor(() => expect(container.querySelector(".group")).not.toBeNull());
        const group = container.querySelector(".group")!;
        expect(group.getAttribute("aria-label")).toBe("🌋 (1)");
        expect(group.querySelector(".voter")?.textContent).toBe("@sam:example.org");
    });

    it("opens a thread from its first message's voters, then a reply's voters, and back one level per Escape", async () => {
        await render(true);
        const escape = (): Promise<void> =>
            act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
        const rootRow = (): HTMLButtonElement => container.querySelector<HTMLButtonElement>('[data-event-id="$root"]')!;
        const replyRow = (): HTMLButtonElement | null =>
            container.querySelector<HTMLButtonElement>('[data-event-id="$reply"]');
        expect(button("1 reply in thread")).toBeDefined();

        // The first message opens its own voters, with a link to the thread.
        await act(async () => rootRow().click());
        await vi.waitFor(() => expect(container.querySelector(".empty")?.textContent).toBe("No one has reacted to this message."));
        await act(async () => button("1 reply in thread").click());
        await vi.waitFor(() => expect(replyRow()?.textContent).toContain("🍞"));
        expect(container.querySelector("h1")?.textContent).toBe("Thread");

        await act(async () => replyRow()!.click());
        await vi.waitFor(() => expect(container.querySelector(".voter")?.textContent).toContain("@pippin:example.org"));
        expect(button("Back").title).toBe("Back to the thread (Esc)");

        await escape();
        expect(container.querySelector("h1")?.textContent).toBe("Thread");

        await escape();
        expect(button("1 reply in thread")).toBeDefined();
        await escape();
        expect(container.querySelector(".subtitle")?.textContent).toBe("Recent messages with reactions or threads");
    });

    it("opens a thread straight from the list, and goes back to the list", async () => {
        await render(true);
        await act(async () => button("1 reply in thread").click());
        await vi.waitFor(() => expect(container.querySelector('[data-event-id="$reply"]')).not.toBeNull());
        expect(container.querySelector("h1")?.textContent).toBe("Thread");
        expect(button("Back").title).toBe("Back to the message list (Esc)");

        await act(async () => button("Back").click());
        expect(container.querySelector(".subtitle")?.textContent).toBe("Recent messages with reactions or threads");
    });

    it("shows German text when Element's language is German", async () => {
        setLanguage("de");
        await render();
        expect(button("Aktualisieren")).toBeDefined();
        expect(container.querySelector(".pills")?.getAttribute("aria-label")).toBe("1 Reaktion");
    });

    it("says so when copying fails", async () => {
        Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
        });
        await render();
        await act(async () => container.querySelector<HTMLButtonElement>(".message")!.click());
        await vi.waitFor(() => expect(button("Copy names").disabled).toBe(false));
        await act(async () => button("Copy names").click());
        await vi.waitFor(() => expect(container.querySelector(".copyStatus")?.textContent).toBe("Could not copy"));
    });
});
