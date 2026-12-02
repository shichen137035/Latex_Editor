import { useEffect, useRef, useState } from "react";
import { t } from "../i18n/index.js";
import { readAIDraft, writeAIDraft } from "../ai/draftStorage.js";

const draftKey = "companion:global";

/** Keep keystrokes and draft persistence local to the composer. */
export function CompanionComposer({ busy, running, signedIn, onSend, onStop }: {
  busy: boolean;
  running: boolean;
  signedIn: boolean;
  onSend(content: string): Promise<boolean>;
  onStop(): void;
}) {
  const [draft, setDraft] = useState(() => readAIDraft(draftKey) || readAIDraft("companion:home"));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  useEffect(() => {
    const timer = window.setTimeout(() => writeAIDraft(draftKey, draft), 500);
    return () => window.clearTimeout(timer);
  }, [draft]);
  useEffect(() => {
    writeAIDraft("companion:home", "");
    const flush = () => writeAIDraft(draftKey, draftRef.current);
    window.addEventListener("pagehide", flush);
    return () => { window.removeEventListener("pagehide", flush); flush(); };
  }, []);
  const send = async () => {
    if (busy || running || !signedIn || !draft.trim()) return;
    const submitted = draft;
    if (await onSend(submitted)) setDraft(current => current === submitted ? "" : current);
  };
  return <form className="companion-chat-compose" onSubmit={event => { event.preventDefault(); void send(); }}>
    <textarea aria-label={t("ai.messagePlaceholder")} placeholder={t("ai.messagePlaceholder")} value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={event => {
      if (!event.nativeEvent.isComposing && event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); }
    }}/>
    {running ? <button type="button" onClick={onStop}>{t("ai.stop")}</button> : <button type="submit" disabled={busy || !draft.trim() || !signedIn}>{t("ai.send")}</button>}
  </form>;
}
