import type { IRoomEvent } from "matrix-widget-api";

import { ANNOTATION, REACTION, REDACTION, THREAD } from "./widget";

export interface Reaction {
    eventId: string;
    targetEventId: string;
    key: string;
    sender: string;
    ts: number;
}

/** Parses a reaction from a raw event, or returns null if invalid or ignored. */
export function toReaction(event: IRoomEvent): Reaction | null {
    if (event.type !== REACTION) return null;
    // Redacted reactions have their content stripped and drop out here.
    const relation = event.content?.["m.relates_to"] as
        | { rel_type?: unknown; event_id?: unknown; key?: unknown }
        | undefined;
    if (relation?.rel_type !== ANNOTATION) return null;
    // Remote events may have non-string fields, which would break rendering.
    if (typeof relation.event_id !== "string" || typeof relation.key !== "string") return null;
    if (!relation.event_id || !relation.key) return null;
    if (!event.sender || !event.event_id) return null;
    return {
        eventId: event.event_id,
        targetEventId: relation.event_id,
        key: relation.key,
        sender: event.sender,
        ts: event.origin_server_ts ?? 0,
    };
}

/**
 * Returns the redacted event ID, or null if not a redaction. Room versions 1–10 put `redacts`
 * at the top level; version 11 moved it into `content`.
 */
export function redactedEventId(event: IRoomEvent): string | null {
    if (event.type !== REDACTION) return null;
    const inContent = event.content?.redacts;
    if (typeof inContent === "string") return inContent;
    const topLevel = (event as IRoomEvent & { redacts?: unknown }).redacts;
    return typeof topLevel === "string" ? topLevel : null;
}

export interface Voter {
    userId: string;
    name: string;
}

export interface Group {
    key: string;
    count: number;
    voters: Voter[];
}

/** Groups reactions by key (one entry per sender per key), sorted by count descending with voters sorted by name. */
export function group(reactions: Iterable<Reaction>, nameOf: (userId: string) => string): Group[] {
    const sendersByKey = new Map<string, Set<string>>();
    for (const { key, sender } of reactions) {
        let senders = sendersByKey.get(key);
        if (!senders) sendersByKey.set(key, (senders = new Set()));
        senders.add(sender);
    }
    const groups = [...sendersByKey].map(([key, senders]) => {
        const voters = [...senders]
            .map((userId) => ({ userId, name: nameOf(userId) }))
            .sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));
        return { key, count: voters.length, voters };
    });
    groups.sort((a, b) => b.count - a.count);
    return groups;
}

/** Updates the user-ID-to-display-name map from `m.room.member` state. */
export function updateNames(names: Map<string, string>, members: IRoomEvent[]): void {
    for (const { state_key: userId, content } of members) {
        if (!userId) continue;
        const name = content?.displayname;
        if (typeof name === "string" && name.trim()) names.set(userId, name);
        // Keep the display name of members who left.
        else if (content?.membership === "join") names.delete(userId);
    }
}

const PREVIEW_LENGTH = 90;

/** Returns a short single-line preview of a message body. */
export function preview(event: IRoomEvent): string {
    const content = event.content ?? {};
    let body = typeof content.body === "string" ? content.body : "";
    if (!body) {
        body = typeof content.msgtype === "string" ? `[${content.msgtype}]` : "[message]";
    }
    body = body.replace(/\s+/g, " ").trim();
    return body.length > PREVIEW_LENGTH ? body.slice(0, PREVIEW_LENGTH - 1) + "…" : body;
}

function relType(event: IRoomEvent): unknown {
    return (event.content?.["m.relates_to"] as { rel_type?: unknown } | undefined)?.rel_type;
}

export function isThreadReply(event: IRoomEvent): boolean {
    return relType(event) === THREAD;
}

export function isEdit(event: IRoomEvent): boolean {
    return relType(event) === "m.replace";
}

/** Deleted messages arrive from Element with empty content. */
export function isDeleted(event: IRoomEvent): boolean {
    return !event.content || Object.keys(event.content).length === 0;
}
