import type { IRoomEvent } from "matrix-widget-api";

import {
    group,
    isDeleted,
    isEdit,
    isThreadReply,
    preview,
    redactedEventId,
    toReaction,
    updateNames,
    type Group,
    type Reaction,
} from "./reactions";
import { MESSAGE, type Connection } from "./widget";

/** Limits for messages and reactions read from Element's loaded timeline. */
const MESSAGE_LIMIT = 1000;
const LOCAL_REACTION_LIMIT = 5000;
/** Interval for reloading an open thread, since Element does not reliably forward thread activity. */
export const THREAD_RECHECK_MS = 120_000;
/**
 * Number of recent messages checked on the homeserver on open and Refresh. Element does not
 * reliably report threads and omits reactions it loaded before their target message.
 */
const CHECK_LIMIT = 50;
/**
 * Delays between follow-up checks after opening, since Element loads the widget alongside the
 * room before most messages are in memory.
 */
const LOOK_AGAIN_MS = [3_000, 3_000, 6_000];
/** Maximum concurrent homeserver requests. */
const CONCURRENCY = 4;

export interface MessageSummary {
    eventId: string;
    senderName: string;
    ts: number;
    preview: string;
    /** Known reaction count; for older messages, a lower bound until opened. */
    localCount: number;
    /** Per-emoji counts, sorted by count descending (matching Element's pills). */
    reactions: { key: string; count: number }[];
    /** Latest known reaction or thread reply timestamp, used for sorting. */
    lastActivityTs: number;
    /** Thread reply count (0 if none). */
    threadReplies: number;
    /** True if the thread has more replies than {@link threadReplies}. */
    threadRepliesMore: boolean;
}

/** `loading` until every page is read; `error` if a page failed, so the list may be incomplete. */
export type DetailStatus = "loading" | "complete" | "error";

export interface Detail {
    eventId: string;
    status: DetailStatus;
    total: number;
    groups: Group[];
    /** The target message, if loaded. */
    message?: MessageSummary;
}

export interface ThreadView {
    rootId: string;
    /** Thread root message, if loaded by Element. */
    root?: MessageSummary;
    /** True if opened from the message list (controls where Back returns). */
    fromList: boolean;
    /** Replies, oldest first, with reactions from the last read. */
    replies: MessageSummary[];
    status: DetailStatus;
}

export interface Snapshot {
    phase: "connecting" | "ready" | "failed";
    /** Set when `phase` is "failed". */
    error?: string;
    messages: MessageSummary[];
    /** True while recent messages are being checked on the homeserver. */
    checking: boolean;
    /** True if part of the last check failed (list may be incomplete). */
    checkFailed: boolean;
    thread: ThreadView | null;
    /** Open voter list, if any; can be open on top of a thread. */
    selected: Detail | null;
}

type Listener = () => void;

interface ThreadState {
    rootId: string;
    fromList: boolean;
    replies: Map<string, IRoomEvent>;
    /** Reactions per reply from the last read. */
    reactions: Map<string, Map<string, Reaction>>;
    status: DetailStatus;
    timer?: ReturnType<typeof setTimeout>;
}

interface ThreadCheck {
    count: number;
    more: boolean;
    latestTs: number;
}

/** Runs `task` over `items` with at most `limit` in flight. */
async function inPool<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) await task(items[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Widget state: recent messages with reactions or threads, the selected message's voter list,
 * and an optional open thread.
 *
 * Starts from Element's in-memory timeline, then queries the homeserver because Element omits
 * some reactions and does not reliably report threads: recent messages' reactions and threads on
 * open and Refresh, a message's full reactions when opened, and an open thread every 2 minutes.
 */
export class VotesStore {
    private readonly listeners = new Set<Listener>();
    private snapshot: Snapshot = { phase: "connecting", messages: [], checking: false, checkFailed: false, thread: null, selected: null };
    private phase: Snapshot["phase"] = "connecting";
    private error?: string;
    private readonly messages = new Map<string, IRoomEvent>();
    private readonly localReactions = new Map<string, Reaction>();
    /** Reactions fetched from the homeserver, keyed by target event ID then reaction event ID. */
    private readonly fetched = new Map<string, Map<string, Reaction>>();
    private threadChecks = new Map<string, ThreadCheck>();
    private checking = false;
    private checkFailed = false;
    /** Event IDs seen redacted, preventing in-flight reads from restoring them. */
    private readonly redacted = new Set<string>();
    /** Display names keyed by user ID. */
    private readonly names = new Map<string, string>();
    private selectedId: string | null = null;
    private status: DetailStatus = "complete";
    private thread: ThreadState | null = null;
    /** Incremented to invalidate in-flight reads. */
    private selectGeneration = 0;
    private threadGeneration = 0;
    private checkGeneration = 0;
    private disposed = false;

    public constructor(
        private readonly connection: Connection,
        private readonly lookAgain: readonly number[] = LOOK_AGAIN_MS,
    ) {
        void this.init();
    }

    public subscribe = (listener: Listener): (() => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };

    public getSnapshot = (): Snapshot => this.snapshot;

    public dispose(): void {
        this.disposed = true;
        this.closeThread();
        this.listeners.clear();
    }

    /** Opens the voter list for a room message or a reply in the open thread. */
    public select = (eventId: string): void => {
        this.selectedId = eventId;
        if (!this.thread?.replies.has(eventId)) void this.loadSelected();
        this.emit();
    };

    /** Opens a message's thread, from either the message list or its voter list. */
    public openThread = (rootId: string): void => {
        const fromList = this.selectedId === null;
        this.selectedId = null;
        this.thread = { rootId, fromList, replies: new Map(), reactions: new Map(), status: "loading" };
        void this.readThread();
        this.emit();
    };

    /** Goes back one screen: reply voters → thread → where the thread was opened → message list. */
    public back = (): void => {
        if (this.selectedId) {
            this.selectedId = null;
            this.emit();
        } else if (this.thread) {
            const { rootId, fromList } = this.thread;
            this.closeThread();
            if (fromList) this.emit();
            else this.select(rootId);
        }
    };

    /** Reloads the current screen (called on Refresh or Retry). */
    public refresh = (): void => {
        if (this.thread) void this.readThread();
        else if (this.selectedId) void this.loadSelected();
        else void this.reload();
    };

    private async init(): Promise<void> {
        this.connection.onMembers((members) => {
            updateNames(this.names, members);
            this.emit();
        });
        try {
            await this.connection.ready;
            this.connection.onLiveEvent(this.onLiveEvent);
            await this.loadTimeline();
            this.phase = "ready";
            this.emit();
            void this.checkRecent(this.lookAgain);
        } catch (error) {
            console.error("[element-emoji-reactions] could not start", error);
            this.phase = "failed";
            this.error = error instanceof Error ? error.message : String(error);
            this.emit();
        }
    }

    private async reload(): Promise<void> {
        // Element may still be loading the room if the first check is still running.
        const lookAgain = this.checking ? this.lookAgain : [];
        const generation = ++this.checkGeneration; // cancel any in-flight check
        try {
            await this.loadTimeline(true);
            if (generation === this.checkGeneration) void this.checkRecent(lookAgain);
        } catch (error) {
            // Keep showing what we have; the next refresh can try again.
            console.warn("[element-emoji-reactions] refresh failed", error);
            if (generation !== this.checkGeneration) return;
            this.checking = false;
            this.checkFailed = true;
            this.emit();
        }
    }

    /** Syncs from Element's loaded timeline (deleted events are omitted or have empty content). */
    private async loadTimeline(replace = false): Promise<void> {
        const [messages, reactions] = await Promise.all([
            this.connection.readMessages(MESSAGE_LIMIT),
            this.connection.readLocalReactions(LOCAL_REACTION_LIMIT),
        ]);
        if (replace) {
            this.messages.clear();
            this.localReactions.clear();
        }
        for (const raw of [...messages, ...reactions]) this.apply(raw);
        this.emit();
    }

    private readonly nameOf = (userId: string): string => this.names.get(userId) ?? userId;

    private readonly onLiveEvent = (raw: IRoomEvent): void => {
        this.apply(raw);
        this.emit();
    };

    /**
     * Applies a message, reaction, or redaction from Element. Thread replies are left to thread
     * reads; reactions to them are stored but unused here.
     */
    private apply(raw: IRoomEvent): void {
        const redacted = redactedEventId(raw);
        if (redacted) {
            this.forget(redacted);
        } else if (raw.type === MESSAGE) {
            if (!raw.event_id || isEdit(raw) || isThreadReply(raw)) return;
            if (isDeleted(raw)) this.forget(raw.event_id);
            else if (!this.redacted.has(raw.event_id)) this.messages.set(raw.event_id, raw);
        } else {
            const reaction = toReaction(raw);
            // Content-stripped reaction events have been redacted.
            if (!reaction) this.forget(raw.event_id);
            else if (!this.redacted.has(reaction.eventId)) this.localReactions.set(reaction.eventId, reaction);
        }
    }

    /** Removes a redacted reaction or message from all state. */
    private forget(eventId: string): void {
        this.redacted.add(eventId);
        this.localReactions.delete(eventId);
        this.messages.delete(eventId);
        for (const perMessage of this.fetched.values()) perMessage.delete(eventId);
        if (this.thread) {
            this.thread.replies.delete(eventId);
            for (const perReply of this.thread.reactions.values()) perReply.delete(eventId);
        }
    }

    /**
     * Fetches all reactions for a message from the homeserver. Returns false without saving if
     * `current()` becomes false.
     */
    private async fetchReactions(eventId: string, current: () => boolean): Promise<boolean> {
        const knownBefore = [...this.localReactions.values()].filter((r) => r.targetEventId === eventId);
        const reactions = await this.readAllReactions(eventId, current);
        if (!reactions) return false;
        // Drop reactions redacted while later pages were being fetched.
        for (const id of reactions.keys()) if (this.redacted.has(id)) reactions.delete(id);
        this.fetched.set(eventId, reactions);
        // Drop local reactions the homeserver no longer returns (removed without a live redaction).
        for (const { eventId: id } of knownBefore) if (!reactions.has(id)) this.localReactions.delete(id);
        return true;
    }

    /** Fetches all reactions for an event from the homeserver, or null if `current()` becomes false. */
    private async readAllReactions(eventId: string, current: () => boolean): Promise<Map<string, Reaction> | null> {
        const reactions = new Map<string, Reaction>();
        let from: string | undefined;
        do {
            const page = await this.connection.readReactionsPage(eventId, from);
            if (!current()) return null;
            for (const raw of page.chunk) {
                const reaction = toReaction(raw);
                if (reaction && reaction.targetEventId === eventId && !this.redacted.has(reaction.eventId)) {
                    reactions.set(reaction.eventId, reaction);
                }
            }
            from = page.nextBatch;
        } while (from);
        return reactions;
    }

    private async loadSelected(): Promise<void> {
        const eventId = this.selectedId;
        if (!eventId) return;
        const generation = ++this.selectGeneration;
        const current = (): boolean =>
            !this.disposed && this.selectedId === eventId && generation === this.selectGeneration;
        this.status = "loading";
        this.emit();
        try {
            if (!(await this.fetchReactions(eventId, current))) return;
            this.status = "complete";
        } catch (error) {
            if (!current()) return;
            console.warn("[element-emoji-reactions] failed to load the full reaction list", error);
            this.status = "error";
        }
        this.emit();
    }

    /**
     * Checks recent messages' reactions and threads on the homeserver, then rechecks after each
     * delay in `lookAgain` for newly loaded messages and failed reads.
     */
    private async checkRecent(lookAgain: readonly number[] = []): Promise<void> {
        const generation = ++this.checkGeneration;
        const current = (): boolean => !this.disposed && generation === this.checkGeneration;
        const done = new Set<string>();
        const look = async (failures = 0): Promise<void> => {
            const ids = [...this.messages.values()]
                .sort((a, b) => b.origin_server_ts - a.origin_server_ts)
                .slice(0, CHECK_LIMIT)
                .map((m) => m.event_id);
            const checks = ids.flatMap((id) => [
                { key: `reactions ${id}`, run: () => this.checkReactions(id, current) },
                { key: `thread ${id}`, run: () => this.checkThread(id, current) },
            ]);
            const missing = checks.filter(({ key }) => !done.has(key));
            await inPool(missing, CONCURRENCY, async ({ key, run }) => {
                if (!current()) return;
                try {
                    await run();
                    done.add(key);
                } catch (error) {
                    if (failures++ === 0) console.warn("[element-emoji-reactions] could not check a message", error);
                }
            });
            if (current()) this.checkFailed = failures > 0;
        };

        this.checking = true;
        this.checkFailed = false;
        this.emit();
        await look();
        for (const ms of lookAgain) {
            if (!current()) return;
            this.emit();
            await new Promise((resolve) => setTimeout(resolve, ms));
            if (!current()) return;
            let failures = 0;
            try {
                await this.loadTimeline();
            } catch (error) {
                console.warn("[element-emoji-reactions] could not read the timeline again", error);
                failures = 1;
            }
            await look(failures);
        }
        if (!current()) return;
        this.checking = false;
        this.emit();
    }

    private async checkReactions(id: string, current: () => boolean): Promise<void> {
        // Discard this read if the user has opened the message; loadSelected reads it separately.
        const read = await this.fetchReactions(id, () => current() && this.selectedId !== id);
        if (read && this.fetched.get(id)!.size > 0) this.emit();
    }

    private async checkThread(id: string, current: () => boolean): Promise<void> {
        const page = await this.connection.readThreadPage(id);
        if (!current()) return;
        const replies = page.chunk.filter((r) => !isDeleted(r) && !this.redacted.has(r.event_id));
        this.threadChecks.set(id, {
            count: replies.length,
            more: !!page.nextBatch,
            latestTs: Math.max(0, ...replies.map((r) => r.origin_server_ts)),
        });
        if (replies.length > 0) this.emit();
    }

    // --- Threads ---

    private closeThread(): void {
        if (this.thread) clearTimeout(this.thread.timer);
        this.thread = null;
    }

    /**
     * Reloads the open thread's replies and their reactions, replacing previous data so
     * server-side removals disappear, then schedules the next reload.
     */
    private async readThread(): Promise<void> {
        const thread = this.thread;
        if (!thread) return;
        clearTimeout(thread.timer);
        const generation = ++this.threadGeneration;
        const current = (): boolean => !this.disposed && this.thread === thread && generation === this.threadGeneration;
        try {
            const replies = new Map<string, IRoomEvent>();
            let from: string | undefined;
            do {
                const page = await this.connection.readThreadPage(thread.rootId, from);
                if (!current()) return;
                for (const raw of page.chunk) {
                    if (!isDeleted(raw) && !this.redacted.has(raw.event_id)) replies.set(raw.event_id, raw);
                }
                from = page.nextBatch;
            } while (from);

            const reactions = new Map<string, Map<string, Reaction>>();
            await inPool([...replies.keys()], CONCURRENCY, async (replyId) => {
                const read = await this.readAllReactions(replyId, current);
                if (read) reactions.set(replyId, read);
            });
            if (!current()) return;
            thread.replies = replies;
            thread.reactions = reactions;
            thread.status = "complete";
        } catch (error) {
            if (!current()) return;
            console.warn("[element-emoji-reactions] failed to read the thread", error);
            thread.status = "error";
        }
        this.emit();
        this.scheduleThreadRead(thread);
    }

    private scheduleThreadRead(thread: ThreadState): void {
        thread.timer = setTimeout(() => {
            if (this.thread !== thread) return;
            // Skip reloading while Element's window is hidden; try again next interval.
            if (document.visibilityState === "hidden") this.scheduleThreadRead(thread);
            else void this.readThread();
        }, THREAD_RECHECK_MS);
    }

    // --- Snapshot ---

    private summarize(event: IRoomEvent, reactions: Reaction[]): MessageSummary {
        // Deduplicate to one reaction per sender per emoji, matching Element and the voter list.
        const pills = group(reactions, this.nameOf).map(({ key, count }) => ({ key, count }));
        const thread = this.threadChecks.get(event.event_id);
        return {
            eventId: event.event_id,
            senderName: this.nameOf(event.sender),
            ts: event.origin_server_ts,
            preview: preview(event),
            localCount: pills.reduce((sum, r) => sum + r.count, 0),
            reactions: pills,
            lastActivityTs: Math.max(thread?.latestTs ?? 0, ...reactions.map((r) => r.ts)),
            threadReplies: thread?.count ?? 0,
            threadRepliesMore: thread?.more ?? false,
        };
    }

    private compute(): Snapshot {
        // Merge homeserver-fetched reactions with Element's local reactions.
        const byMessage = new Map<string, Map<string, Reaction>>();
        for (const [eventId, reactions] of this.fetched) byMessage.set(eventId, new Map(reactions));
        for (const reaction of this.localReactions.values()) {
            const known = byMessage.get(reaction.targetEventId);
            if (known) known.set(reaction.eventId, reaction);
            else byMessage.set(reaction.targetEventId, new Map([[reaction.eventId, reaction]]));
        }
        const summaryOf = (event: IRoomEvent): MessageSummary =>
            this.summarize(event, [...(byMessage.get(event.event_id)?.values() ?? [])]);

        const messages = [...this.messages.values()]
            .map(summaryOf)
            .filter((m) => m.localCount > 0 || m.threadReplies > 0)
            // Most recent activity first so active votes stay at the top.
            .sort((a, b) => b.lastActivityTs - a.lastActivityTs);

        const state = this.thread;
        const rootEvent = state && this.messages.get(state.rootId);
        const thread: ThreadView | null = state && {
            rootId: state.rootId,
            root: rootEvent ? summaryOf(rootEvent) : undefined,
            fromList: state.fromList,
            replies: [...state.replies.values()]
                .sort((a, b) => a.origin_server_ts - b.origin_server_ts)
                .map((reply) => this.summarize(reply, [...(state.reactions.get(reply.event_id)?.values() ?? [])])),
            status: state.status,
        };

        let selected: Detail | null = null;
        const selectedId = this.selectedId;
        if (selectedId) {
            const reply = state?.replies.get(selectedId);
            // Thread replies use reactions from the last thread read.
            const byId = reply ? state!.reactions.get(selectedId) : byMessage.get(selectedId);
            const reactions = [...(byId?.values() ?? [])];
            const event = reply ?? this.messages.get(selectedId);
            const groups = group(reactions, this.nameOf);
            selected = {
                eventId: selectedId,
                status: reply ? state!.status : this.status,
                total: groups.reduce((sum, g) => sum + g.count, 0),
                groups,
                message: event && this.summarize(event, reactions),
            };
        }

        return {
            phase: this.phase,
            error: this.error,
            messages,
            checking: this.checking,
            checkFailed: this.checkFailed,
            thread,
            selected,
        };
    }

    private emit(): void {
        if (this.disposed) return;
        this.snapshot = this.compute();
        for (const listener of this.listeners) listener();
    }
}
