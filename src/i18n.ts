/**
 * User-facing text in English and German. The language comes from Element's
 * `$org.matrix.msc2873.client_language` URL template, falling back to the browser language.
 */

export type Language = "en" | "de";

const en = {
    connecting: "Connecting to Element…",
    connectFailed:
        "The widget could not read this room. It needs the permissions Element asks for: open another room, come back, and click Approve.",
    title: "Emoji Reactions",
    listSubtitle: "Recent messages with reactions or threads",
    refresh: "Refresh",
    noMessages: "No messages with reactions or threads in the loaded part of this room yet.",
    olderMessages: "To include older messages, scroll up in the room, then press Refresh.",
    reactionCount: (count: number): string => (count === 1 ? "1 reaction" : `${count} reactions`),
    threadReplies: (count: number, more = false): string =>
        more ? `${count}+ replies in thread` : count === 1 ? "1 reply in thread" : `${count} replies in thread`,
    checkingRecent: "Checking recent messages…",
    back: "Back",
    backToList: "Back to the message list (Esc)",
    backToThread: "Back to the thread (Esc)",
    backToMessage: "Back to the first message (Esc)",
    threadTitle: "Thread",
    threadSubtitle: "Pick a reply to see who reacted. Updates every 2 minutes.",
    threadLoading: "Loading the thread…",
    threadFailed: "Not all of the thread could be loaded.",
    noReplies: "No replies in this thread.",
    noVoters: "No one has reacted to this message.",
    loading: "Loading all reactions…",
    incomplete: "Not all reactions could be loaded, so this list may be incomplete.",
    retry: "Retry",
    copyNames: "Copy names",
    copied: "Copied",
    copyFailed: "Could not copy",
    notWidget: "This page only works as a widget inside Element.",
};

export type Strings = typeof en;

const de: Strings = {
    connecting: "Verbindung zu Element wird hergestellt…",
    connectFailed:
        "Das Widget konnte diesen Raum nicht lesen. Es braucht die Berechtigungen, nach denen Element fragt: einen anderen Raum öffnen, zurückkehren und auf Genehmigen klicken.",
    title: "Emoji Reactions",
    listSubtitle: "Neueste Nachrichten mit Reaktionen oder Threads",
    refresh: "Aktualisieren",
    noMessages: "Im geladenen Teil dieses Raums gibt es noch keine Nachrichten mit Reaktionen oder Threads.",
    olderMessages: "Für ältere Nachrichten im Raum nach oben scrollen und dann auf Aktualisieren klicken.",
    reactionCount: (count: number): string => (count === 1 ? "1 Reaktion" : `${count} Reaktionen`),
    threadReplies: (count: number, more = false): string =>
        more ? `${count}+ Antworten im Thread` : count === 1 ? "1 Antwort im Thread" : `${count} Antworten im Thread`,
    checkingRecent: "Neueste Nachrichten werden geprüft…",
    back: "Zurück",
    backToList: "Zurück zur Nachrichtenliste (Esc)",
    backToThread: "Zurück zum Thread (Esc)",
    backToMessage: "Zurück zur ersten Nachricht (Esc)",
    threadTitle: "Thread",
    threadSubtitle: "Antwort auswählen. Wird alle 2 Minuten aktualisiert.",
    threadLoading: "Thread wird geladen…",
    threadFailed: "Der Thread konnte nicht vollständig geladen werden.",
    noReplies: "Keine Antworten in diesem Thread.",
    noVoters: "Niemand hat auf diese Nachricht reagiert.",
    loading: "Alle Reaktionen werden geladen…",
    incomplete: "Nicht alle Reaktionen konnten geladen werden. Die Liste ist möglicherweise unvollständig.",
    retry: "Erneut versuchen",
    copyNames: "Namen kopieren",
    copied: "Kopiert",
    copyFailed: "Kopieren fehlgeschlagen",
    notWidget: "Diese Seite funktioniert nur als Widget in Element.",
};

const STRINGS: Record<Language, Strings> = { en, de };

/** Strings for the current language, set once at startup by {@link setLanguage}. */
export let t: Strings = en;
/** BCP 47 locale for formatting dates, e.g. "en-GB". */
export let locale: string | undefined;

/** Picks a supported language from a tag like "de", "de-DE", or "de_DE"; defaults to English. */
export function languageFor(tag: string | null | undefined): Language {
    const primary = (tag ?? "").toLowerCase().split(/[-_]/)[0];
    return primary === "de" ? "de" : "en";
}

/** Returns a valid BCP 47 locale tag, or undefined if missing or invalid. */
export function localeFor(tag: string | null | undefined): string | undefined {
    if (!tag) return undefined;
    const normalized = tag.replace(/_/g, "-");
    try {
        return Intl.DateTimeFormat.supportedLocalesOf([normalized]).length ? normalized : undefined;
    } catch {
        return undefined;
    }
}

/** Sets the widget's language and locale, returning the chosen language. */
export function setLanguage(tag: string | null | undefined): Language {
    const language = languageFor(tag);
    t = STRINGS[language];
    locale = localeFor(tag);
    return language;
}
