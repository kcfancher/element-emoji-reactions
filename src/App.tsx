import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type JSX, type ReactNode } from "react";

import { locale, t } from "./i18n";
import type { Detail, MessageSummary, ThreadView, VotesStore } from "./store";

function formatTime(ts: number): string {
    return new Date(ts).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });
}

function useEscape(onBack: () => void): void {
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === "Escape") {
                event.preventDefault();
                onBack();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [onBack]);
}

/** Copies `text` to the clipboard and briefly shows the result. */
function CopyButton({ label, text, disabled }: { label: string; text: string; disabled?: boolean }): JSX.Element {
    const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
    useEffect(() => {
        if (state === "idle") return;
        const timer = setTimeout(() => setState("idle"), 1500);
        return () => clearTimeout(timer);
    }, [state]);
    const copy = async (): Promise<void> => {
        try {
            await navigator.clipboard.writeText(text);
            setState("copied");
        } catch (error) {
            console.warn("[element-emoji-reactions] clipboard write failed", error);
            setState("failed");
        }
    };
    return (
        <>
            <span className={"copyStatus" + (state === "failed" ? " error" : "")} role="status">
                {state === "copied" ? t.copied : state === "failed" ? t.copyFailed : ""}
            </span>
            <button type="button" className="button" disabled={disabled} onClick={copy}>
                {label}
            </button>
        </>
    );
}

function Pills({ message }: { message: MessageSummary }): JSX.Element | null {
    if (message.localCount === 0) return null;
    return (
        <span className="pills" aria-label={t.reactionCount(message.localCount)}>
            {message.reactions.map((r) => (
                <span key={r.key} className="pill" aria-hidden="true">
                    <span>{r.key}</span>
                    <span className="pillCount">{r.count}</span>
                </span>
            ))}
        </span>
    );
}

function ThreadButton({ message, onClick }: { message: MessageSummary; onClick: () => void }): JSX.Element | null {
    if (message.threadReplies === 0) return null;
    return (
        <button type="button" className="link threadLink" onClick={onClick}>
            <span aria-hidden="true">💬 </span>
            {t.threadReplies(message.threadReplies, message.threadRepliesMore)}
            <span aria-hidden="true"> →</span>
        </button>
    );
}

function MessageRow({ message, onClick }: { message: MessageSummary; onClick: () => void }): JSX.Element {
    return (
        <button type="button" className="message" data-event-id={message.eventId} onClick={onClick}>
            <span className="meta">
                <span className="sender">{message.senderName}</span>
                <span>{formatTime(message.ts)}</span>
            </span>
            <span className="preview">{message.preview}</span>
            <Pills message={message} />
        </button>
    );
}

function Rows({
    messages,
    onSelect,
    onOpenThread,
}: {
    messages: MessageSummary[];
    onSelect: (eventId: string) => void;
    onOpenThread?: (eventId: string) => void;
}): JSX.Element {
    return (
        <ul className="messages">
            {messages.map((m) => (
                <li key={m.eventId}>
                    <MessageRow message={m} onClick={() => onSelect(m.eventId)} />
                    {onOpenThread && <ThreadButton message={m} onClick={() => onOpenThread(m.eventId)} />}
                </li>
            ))}
        </ul>
    );
}

function Failure({ text, onRetry }: { text: string; onRetry: () => void }): JSX.Element {
    return (
        <p className="status error" role="alert">
            {text}{" "}
            <button type="button" className="link" onClick={onRetry}>
                {t.retry}
            </button>
        </p>
    );
}

const scrollPositions = new Map<string, number>();

/** Scroll container that restores its scroll position when remounted with the same `id`. */
function KeptScroll({ id, children }: { id: string; children: ReactNode }): JSX.Element {
    const ref = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        ref.current!.scrollTop = scrollPositions.get(id) ?? 0;
        scrollPositions.set(id, ref.current!.scrollTop); // the browser clamps it if the content shrank
    }, [id]);
    return (
        <div className="scroll" ref={ref} onScroll={(event) => scrollPositions.set(id, event.currentTarget.scrollTop)}>
            {children}
        </div>
    );
}

function Context({ message }: { message: MessageSummary }): JSX.Element {
    return (
        <p className="context">
            <span className="sender">{message.senderName}</span> · {formatTime(message.ts)}
            <br />
            <span className="preview">{message.preview}</span>
        </p>
    );
}

function BackButton({ hint, onBack }: { hint: string; onBack: () => void }): JSX.Element {
    const ref = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        ref.current?.focus();
    }, []);
    useEscape(onBack);
    return (
        <button type="button" className="link" ref={ref} title={hint} onClick={onBack}>
            ← {t.back}
        </button>
    );
}

function MessageList({
    messages,
    checking,
    checkFailed,
    onSelect,
    onOpenThread,
    onRefresh,
}: {
    messages: MessageSummary[];
    checking: boolean;
    checkFailed: boolean;
    onSelect: (eventId: string) => void;
    onOpenThread: (eventId: string) => void;
    onRefresh: () => void;
}): JSX.Element {
    return (
        <>
            <header className="bar">
                <div className="heading">
                    <h1>{t.title}</h1>
                    <p className="subtitle" role="status">
                        {checking ? t.checkingRecent : t.listSubtitle}
                    </p>
                </div>
                <button type="button" className="link" onClick={onRefresh}>
                    {t.refresh}
                </button>
            </header>
            {checkFailed && <Failure text={t.incomplete} onRetry={onRefresh} />}
            <KeptScroll id="list">
                {messages.length > 0 && <Rows messages={messages} onSelect={onSelect} onOpenThread={onOpenThread} />}
                <p className="empty">
                    {messages.length === 0 && t.noMessages} {t.olderMessages}
                </p>
            </KeptScroll>
        </>
    );
}

function ThreadScreen({
    thread,
    onSelect,
    onBack,
    onRefresh,
}: {
    thread: ThreadView;
    onSelect: (eventId: string) => void;
    onBack: () => void;
    onRefresh: () => void;
}): JSX.Element {
    return (
        <>
            <header className="bar">
                <BackButton hint={thread.fromList ? t.backToList : t.backToMessage} onBack={onBack} />
                <div className="heading">
                    <h1>{t.threadTitle}</h1>
                    <p className="subtitle">{t.threadSubtitle}</p>
                </div>
                <button type="button" className="link" onClick={onRefresh}>
                    {t.refresh}
                </button>
            </header>
            {thread.root && <Context message={thread.root} />}
            {thread.status === "error" && <Failure text={t.threadFailed} onRetry={onRefresh} />}
            <KeptScroll id={thread.rootId}>
                {thread.replies.length > 0 ? (
                    <Rows messages={thread.replies} onSelect={onSelect} />
                ) : thread.status === "loading" ? (
                    <p className="status" role="status">
                        {t.threadLoading}
                    </p>
                ) : (
                    thread.status === "complete" && <p className="empty">{t.noReplies}</p>
                )}
            </KeptScroll>
        </>
    );
}

function DetailView({
    detail,
    backHint,
    onBack,
    onRetry,
    onOpenThread,
}: {
    detail: Detail;
    backHint: string;
    onBack: () => void;
    onRetry: () => void;
    onOpenThread: (eventId: string) => void;
}): JSX.Element {
    const message = detail.message;
    const names = detail.groups.map((g) => `${g.key}: ${g.voters.map((v) => v.name).join(", ")}`).join("\n");

    return (
        <>
            <header className="bar">
                <BackButton hint={backHint} onBack={onBack} />
                <h1>{t.title}</h1>
            </header>
            {message && <Context message={message} />}
            {message && <ThreadButton message={message} onClick={() => onOpenThread(message.eventId)} />}

            {detail.status === "error" && <Failure text={t.incomplete} onRetry={onRetry} />}
            <div className="scroll">
                {detail.groups.map((g) => (
                    <section key={g.key} className="group" aria-label={`${g.key} (${g.count})`}>
                        <h2 className="groupHeading" aria-hidden="true">
                            <span>{g.key}</span>
                            <span className="groupCount">{g.count}</span>
                        </h2>
                        <ul className="voters">
                            {g.voters.map((v) => (
                                <li key={v.userId} className="voter">
                                    <span className="name">{v.name}</span>
                                    {v.name !== v.userId && <span className="userId">{v.userId}</span>}
                                </li>
                            ))}
                        </ul>
                    </section>
                ))}
                {detail.total === 0 && detail.status === "complete" && <p className="empty">{t.noVoters}</p>}
                {detail.status === "loading" && (
                    <p className="status" role="status">
                        {t.loading}
                    </p>
                )}
            </div>

            <footer className="actions">
                <CopyButton label={t.copyNames} text={names} disabled={detail.total === 0} />
            </footer>
        </>
    );
}

export function App({ store }: { store: VotesStore }): JSX.Element {
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
    if (snapshot.phase === "connecting") {
        return <p className="status">{t.connecting}</p>;
    }
    if (snapshot.phase === "failed") {
        return (
            <p className="status error" role="alert">
                {t.connectFailed} ({snapshot.error})
            </p>
        );
    }
    if (snapshot.selected) {
        return (
            <DetailView
                key={snapshot.selected.eventId}
                detail={snapshot.selected}
                backHint={snapshot.thread ? t.backToThread : t.backToList}
                onBack={store.back}
                onRetry={store.refresh}
                onOpenThread={store.openThread}
            />
        );
    }
    if (snapshot.thread) {
        return (
            <ThreadScreen
                key={snapshot.thread.rootId}
                thread={snapshot.thread}
                onSelect={store.select}
                onBack={store.back}
                onRefresh={store.refresh}
            />
        );
    }
    return (
        <MessageList
            messages={snapshot.messages}
            checking={snapshot.checking}
            checkFailed={snapshot.checkFailed}
            onSelect={store.select}
            onOpenThread={store.openThread}
            onRefresh={store.refresh}
        />
    );
}
