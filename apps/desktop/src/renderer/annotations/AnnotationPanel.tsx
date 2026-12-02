import { createPortal } from "react-dom";
import { t } from "../i18n/index.js";
import type { AnnotationResolution, ProjectAnnotation } from "@latex-editor/contracts";
import "./annotations.css";

export type AnnotationPanelProps = {
  annotations: ProjectAnnotation[];
  loading: boolean;
  busy: boolean;
  error?: string;
  writable: boolean;
  resolve(annotation: ProjectAnnotation): AnnotationResolution;
  onNavigate(annotation: ProjectAnnotation, resolution: AnnotationResolution): void;
  onAskAI(annotation: ProjectAnnotation, resolution: AnnotationResolution): void;
  onEdit(annotation: ProjectAnnotation): void;
  onRemove(annotation: ProjectAnnotation): Promise<void>;
  onRefresh(): void;
  onAdd?(): void;
  canAdd?: boolean;
  toolbarTarget?: HTMLElement | null;
};

export function AnnotationPanel(props: AnnotationPanelProps) {
  const remove = async (annotation: ProjectAnnotation) => {
    if (!props.writable || props.busy) return;
    if (!window.confirm(t(annotation.kind === "suggestion" ? "annotations.completeConfirm" : "annotations.deleteConfirm"))) return;
    try { await props.onRemove(annotation); }
    catch { /* The project annotation controller displays the persisted-operation error. */ }
  };
  const toolbar = <div className="annotation-toolbar">
    <button type="button" disabled={props.busy || !props.writable || !props.onAdd || props.canAdd === false} onClick={props.onAdd}
      aria-label={t("annotations.add")} title={t(props.canAdd === false ? "annotations.addingHint" : "annotations.add")}><span aria-hidden="true">＋</span></button>
    <button type="button" disabled={props.loading || props.busy} onClick={props.onRefresh} aria-label={t("annotations.refresh")} title={t("annotations.refresh")}><span aria-hidden="true">↻</span></button>
  </div>;
  return <section className="annotation-panel" aria-label={t("annotations.title")} aria-busy={props.loading}>
    {props.toolbarTarget ? createPortal(toolbar, props.toolbarTarget) : <header className="annotation-panel-toolbar">{toolbar}</header>}
    {props.error && <p className="annotation-error" role="alert">{props.error}</p>}
    <div className="annotation-list">
      {props.annotations.map(annotation => {
        const resolution = props.resolve(annotation);
        const line = "line" in resolution ? resolution.line : annotation.anchor.line;
        const location = t("annotations.location", { path: annotation.path, line });
        const excerpt = annotation.anchor.quote.length > 500 ? `${annotation.anchor.quote.slice(0, 500)}…` : annotation.anchor.quote;
        return <article className={`annotation-card ${annotation.kind}`} key={annotation.id}>
          <div className="annotation-card-heading"><span className="annotation-kind">{t(`annotations.${annotation.kind}`)}</span>
            <button type="button" className="annotation-location" title={location} onClick={() => props.onNavigate(annotation, resolution)}>{location}</button></div>
          <button type="button" className="annotation-excerpt" onClick={() => props.onNavigate(annotation, resolution)} title={excerpt} aria-label={`${t("annotations.quote")} · ${location}`}>{excerpt}</button>
          <p className="annotation-text">{annotation.text}</p>
          {(resolution.status === "stale" || resolution.status === "ambiguous") && <p className="annotation-stale">{t(`annotations.${resolution.status}`)}</p>}
          <footer className="annotation-card-actions">
            <button type="button" className="annotation-ask" onClick={() => props.onAskAI(annotation, resolution)}>{t("annotations.askAI")}</button>
            <button type="button" disabled={!props.writable || props.busy} onClick={() => props.onEdit(annotation)}>{t("annotations.edit")}</button>
            <button type="button" className={annotation.kind === "suggestion" ? "annotation-complete" : "annotation-delete"} disabled={!props.writable || props.busy} onClick={() => void remove(annotation)}>{t(annotation.kind === "suggestion" ? "annotations.complete" : "annotations.delete")}</button>
          </footer>
        </article>;
      })}
      {!props.annotations.length && <p className="annotation-empty" role="status">{t(props.loading ? "annotations.loading" : "annotations.empty")}</p>}
    </div>
  </section>;
}
