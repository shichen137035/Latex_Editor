import { expect, it } from "vitest";
import { buildOutline, buildOutlineRows, outlineTitle } from "../../apps/desktop/src/renderer/workbench/outline.js";
import { parsePreview } from "../../apps/desktop/src/renderer/preview/parser.js";
import { DEFAULT_ENVIRONMENTS } from "../../apps/desktop/src/renderer/preview/environments.js";
import { previewNodeAtOffset } from "../../apps/desktop/src/renderer/preview/navigation.js";
import { previewOffsetAtLine } from "../../apps/desktop/src/renderer/workbench/layout.js";

it("displays simple formatting, escaped symbols and math commands as readable titles", () => {
  expect(outlineTitle(String.raw`A \textbf{B \emph{C}} \& D`)).toBe("A B C & D");
  expect(outlineTitle(String.raw`\LaTeX{} and $\alpha + \beta$`)).toBe("LaTeX and α + β");
});

it("reads balanced starred headings with optional arguments and preserves jump lines", () => {
  const source = String.raw`% \section{Ignored}
\section*[Short]{A \textbf{nested {title}} \& more}
\subsection{Next}`;
  expect(buildOutline(source)).toEqual([
    { title: "A nested title & more", level: 1, line: 2, offset: source.indexOf("\\section*") },
    { title: "Next", level: 2, line: 3, offset: source.indexOf("\\subsection") }
  ]);
});

it("ignores headings inside macro arguments and escaped commands", () => {
  const source = String.raw`\newcommand{\fake}{\section{Not real}} \\section{Not real}
\section{Real}`;
  expect(buildOutline(source)).toEqual([{ title: "Real", level: 1, line: 2, offset: source.indexOf("\\section{Real}") }]);
});

it("jumps to the exact heading with indentation, repeated titles and multiple headings on one line", () => {
  const source = "\\section{Repeated}\r\nOld prose.\r\n    \\section{Repeated} \\subsection{Nested}\r\nNew prose.";
  const document = parsePreview(source, "main.tex", DEFAULT_ENVIRONMENTS);
  const items = buildOutline(source);
  expect(items.map(item => item.line)).toEqual([1, 3, 3]);
  expect(items[1]?.offset).toBe(source.lastIndexOf("\\section"));
  expect(previewNodeAtOffset(document.nodes, previewOffsetAtLine(source, 3))).toMatchObject({ title: "Repeated", source: { startOffset: items[1]?.offset } });
  for (const item of items) {
    const node = previewNodeAtOffset(document.nodes, item.offset);
    expect(node).toMatchObject({ kind: "block", title: item.title });
    expect(node?.source.startOffset).toBe(item.offset);
  }
});

it("counts mixed line endings in a single scan across long outlines", () => {
  const source = Array.from({ length: 1500 }, (_, index) => `Text\r\n\\section{Heading ${index}}\rBody\n`).join("");
  const items = buildOutline(source);
  expect(items).toHaveLength(1500);
  expect(items.every((item, index) => item.line === index * 3 + 2 && source.slice(item.offset).startsWith(`\\section{Heading ${index}}`))).toBe(true);
});

it("keeps heading identities through draft commits with repeated titles under different parents", () => {
  const before = "\\section{First}\nBody.\n\\subsection{Repeated}\nA.\n\\section{Second}\nB.\n\\subsection{Repeated}\nC.";
  const initial = buildOutlineRows(buildOutline(before), new Set());
  const after = before.replace("Body.", "Changed prose.\n".repeat(100));
  const updated = buildOutlineRows(buildOutline(after), new Set([initial[0]!.id]));
  expect(updated.map(row => row.id)).toEqual(initial.map(row => row.id));
  expect(updated[1]?.hidden).toBe(true);
  expect(updated[3]?.hidden).toBe(false);
  expect(updated.find(row => row.id === initial[3]!.id)?.offset).toBe(after.lastIndexOf("\\subsection"));
});
