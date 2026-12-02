import { latexHeadingFields } from "@latex-editor/editor-core/latex-source";
import { tokenizeInlineSource, type InlineSourceToken } from "../preview/inlineSource.js";

const levels: Record<string, number> = { chapter: 0, section: 1, subsection: 2, subsubsection: 3, paragraph: 4 };
const symbols: Record<string, string> = { LaTeX: "LaTeX", TeX: "TeX", ldots: "…", dots: "…", alpha: "α", beta: "β", gamma: "γ", delta: "δ", theta: "θ", lambda: "λ", mu: "μ", pi: "π", sigma: "σ", omega: "ω", infty: "∞", times: "×", leq: "≤", geq: "≥" };

/** Compact plain text for navigation; source and formatting stay in the document. */
export function outlineTitle(raw: string): string {
  const flatten = (tokens: InlineSourceToken[]): string => tokens.map(token => {
    if (token.kind === "format") return flatten(token.children ?? []);
    if (token.kind === "citation" || token.kind === "reference") return `[${token.value}]`;
    return token.value;
  }).join("");
  return flatten(tokenizeInlineSource(raw)).replace(/\\[{}]|[{}]/g, token => token.length === 2 ? token[1]! : "").replace(/\\([A-Za-z]+)(?:\{\})?/g, (match, name: string) => symbols[name] ?? match).replace(/~/g, " ").replace(/\s+/g, " ").trim();
}

export interface OutlineItem { title: string; level: number; line: number; offset: number }
export type OutlineRow = OutlineItem & { id: string; hasChildren: boolean; hidden: boolean };

export function buildOutlineRows(items: OutlineItem[], collapsed: ReadonlySet<string>): OutlineRow[] {
  const ancestors: Array<{ id: string; level: number }> = [];
  const siblingCounts = new Map<string, number>();
  return items.map((item, index) => {
    while (ancestors.length > 0 && ancestors[ancestors.length - 1]!.level >= item.level) ancestors.pop();
    const parentId = ancestors[ancestors.length - 1]?.id ?? "";
    const siblingKey = JSON.stringify([parentId, item.level, item.title]);
    const occurrence = siblingCounts.get(siblingKey) ?? 0;
    siblingCounts.set(siblingKey, occurrence + 1);
    const id = `${siblingKey}:${occurrence}`;
    const hidden = ancestors.some(ancestor => collapsed.has(ancestor.id));
    const hasChildren = index + 1 < items.length && items[index + 1]!.level > item.level;
    ancestors.push({ id, level: item.level });
    return { ...item, id, hidden, hasChildren };
  });
}

export function buildOutline(source: string): OutlineItem[] {
  const result: OutlineItem[] = [];
  const newlines = /\r\n|\r|\n/g;
  let newline = newlines.exec(source), line = 1;
  for (const field of latexHeadingFields(source, Object.keys(levels))) {
    while (newline && newline.index < field.start) { line++; newline = newlines.exec(source); }
    result.push({ title: outlineTitle(field.body.value), level: levels[field.command]!, line, offset: field.start });
  }
  return result;
}
