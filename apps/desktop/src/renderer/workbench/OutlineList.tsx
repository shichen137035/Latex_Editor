import { useMemo, useState } from "react";
import { readCollapsedOutline, writeCollapsedOutline } from "../collapseState.js";
import "./outline-list.css";
import { buildOutlineRows, type OutlineItem, type OutlineRow } from "./outline.js";

export function OutlineList({ items, projectId, filePath, onNavigate }: { items: OutlineItem[]; projectId: string; filePath: string; onNavigate(item: OutlineRow): void }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => readCollapsedOutline(projectId, filePath));
  const rows = useMemo(() => buildOutlineRows(items, collapsed), [items, collapsed]);

  const toggle = (id: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      writeCollapsedOutline(projectId, filePath, next);
      return next;
    });
  };

  return <div className="outline-list">
    {rows.filter((row) => !row.hidden).map((row) => <div className="outline-row" key={row.id} style={{ paddingLeft: Math.max(0, row.level) * 15 }}>
      {row.hasChildren
        ? <button type="button" className="outline-toggle" aria-label={row.title} aria-expanded={!collapsed.has(row.id)} onClick={() => toggle(row.id)}>{collapsed.has(row.id) ? "▸" : "▾"}</button>
        : <span className="outline-toggle-spacer" aria-hidden="true" />}
      <button type="button" className="outline-title" title={row.title} onClick={() => onNavigate(row)}>{row.title}</button>
    </div>)}
  </div>;
}
