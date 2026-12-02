import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import type { ProjectAnnotation } from "@latex-editor/contracts";
import { t } from "../i18n/index.js";
import "./annotations.css";

export type AnnotationDialogProps = {
  kind?: ProjectAnnotation["kind"];
  target: { path: string; quote: string; line: number };
  initialText?: string;
  editing?: boolean;
  writable?: boolean;
  onSave(text: string, kind: ProjectAnnotation["kind"]): Promise<void>;
  onClose(): void;
};

export function AnnotationDialog({ kind: initialKind = "suggestion", target, initialText = "", editing = false, writable = true, onSave, onClose }: AnnotationDialogProps) {
  const [kind, setKind] = useState(initialKind);
  const [text, setText] = useState(initialText);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const textRef = useRef<HTMLTextAreaElement>(null);
  const alive = useRef(true);
  const saving = useRef(false);
  const titleId = useId(), textId = useId();
  const title = t(editing ? kind === "note" ? "annotations.editNote" : "annotations.editSuggestion" : kind === "note" ? "annotations.addNote" : "annotations.addSuggestion");
  const excerpt = target.quote.length > 500 ? `${target.quote.slice(0, 500)}…` : target.quote;
  useEffect(() => {
    alive.current = true;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    textRef.current?.focus();
    return () => { alive.current = false; if (previous?.isConnected) previous.focus({ preventScroll: true }); };
  }, []);
  const save = async () => {
    if (saving.current || !writable || !text.trim()) return;
    saving.current = true; setBusy(true); setError("");
    try { await onSave(text.trim(), kind); if (alive.current) onClose(); }
    catch (reason) { if (alive.current) setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { saving.current = false; if (alive.current) setBusy(false); }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (!saving.current) onClose(); }
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void save(); }
    if (event.key !== "Tab") return;
    const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex='0']"));
    const first = controls[0], last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  };
  return <div className="annotation-dialog-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !saving.current) onClose(); }}>
    <section className="annotation-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={onKeyDown}>
      <header><h2 id={titleId}>{title}</h2><button type="button" disabled={busy} onClick={onClose} aria-label={t("common.close")}>×</button></header>
      <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <div className="annotation-dialog-location" title={target.path}>{t("annotations.location", { path: target.path, line: target.line })}</div>
        <blockquote className="annotation-dialog-quote" aria-label={t("annotations.quote")}>{excerpt}</blockquote>
        {!editing && <label className="annotation-type-field"><span>{t("annotations.type")}</span><select value={kind} disabled={busy || !writable} onChange={event => setKind(event.target.value as ProjectAnnotation["kind"])}><option value="suggestion">{t("annotations.suggestion")}</option><option value="note">{t("annotations.note")}</option></select></label>}
        <label className="annotation-text-label" htmlFor={textId}>{t("annotations.text")}</label>
        <textarea id={textId} ref={textRef} value={text} onChange={event => setText(event.target.value)} maxLength={20_000} readOnly={!writable} disabled={busy} placeholder={t("annotations.placeholder")} required/>
        {error && <p className="annotation-error" role="alert">{error}</p>}
        <footer><button type="button" disabled={busy} onClick={onClose}>{t("settings.aiSkillsCancel")}</button><button type="submit" className="annotation-save" disabled={busy || !writable || !text.trim()}>{t("common.save")}</button></footer>
      </form>
    </section>
  </div>;
}
