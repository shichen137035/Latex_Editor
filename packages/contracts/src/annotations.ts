/** All offsets use JavaScript UTF-16 code units, matching editor source ranges. */
export interface AnnotationAnchor {
  start: number;
  end: number;
  quote: string;
  before: string;
  after: string;
  line: number;
}

export interface ProjectAnnotation {
  id: string;
  path: string;
  kind: "note" | "suggestion";
  text: string;
  anchor: AnnotationAnchor;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectAnnotationInput {
  path: string;
  kind: ProjectAnnotation["kind"];
  text: string;
  anchor: AnnotationAnchor;
}

export type AnnotationResolution =
  | { status: "exact" | "relocated"; start: number; end: number; line: number }
  | { status: "stale" | "ambiguous" };

function lineAt(source: string, offset: number): number {
  return 1 + (source.slice(0, offset).match(/\r\n|\r|\n/g)?.length ?? 0);
}

function matchingContextCharacters(source: string, start: number, anchor: AnnotationAnchor): number {
  let before = 0, after = 0;
  while (before < anchor.before.length && start > before && source[start - before - 1] === anchor.before[anchor.before.length - before - 1]) before++;
  const end = start + anchor.quote.length;
  while (after < anchor.after.length && source[end + after] === anchor.after[after]) after++;
  const matching = anchor.before.slice(anchor.before.length - before) + anchor.after.slice(0, after);
  return matching.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
}

export function createAnnotationAnchor(source: string, start: number, end: number): AnnotationAnchor {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > source.length) {
    throw new RangeError("Select a non-empty source range for the annotation.");
  }
  return { start, end, quote: source.slice(start, end), before: source.slice(Math.max(0, start - 80), start), after: source.slice(end, end + 80), line: lineAt(source, start) };
}

/** Resolve only uniquely identifiable text. Ambiguous quotations never pick a nearby match. */
export function resolveAnnotationAnchor(source: string, anchor: AnnotationAnchor): AnnotationResolution {
  if (!anchor.quote || !Number.isSafeInteger(anchor.start) || !Number.isSafeInteger(anchor.end) || anchor.start < 0 || anchor.end - anchor.start !== anchor.quote.length) return { status: "stale" };
  const contextMatches = (start: number) => source.slice(Math.max(0, start - anchor.before.length), start) === anchor.before
    && (anchor.before.length > 0 || start === 0)
    && source.slice(start + anchor.quote.length, start + anchor.quote.length + anchor.after.length) === anchor.after
    && (anchor.after.length > 0 || start + anchor.quote.length === source.length);
  const positioned = source.slice(anchor.start, anchor.end) === anchor.quote;
  if (positioned && contextMatches(anchor.start)) return { status: "exact", start: anchor.start, end: anchor.end, line: lineAt(source, anchor.start) };
  let unique = -1, contextual = -1, count = 0, contextCount = 0;
  for (let start = source.indexOf(anchor.quote); start >= 0; start = source.indexOf(anchor.quote, start + 1)) {
    unique = start;
    count++;
    if (contextMatches(start) && matchingContextCharacters(source, start, anchor) >= 4) { contextual = start; contextCount++; }
    if (count > 1000) return { status: "ambiguous" };
  }
  // A surviving short quotation can belong to an unrelated passage after its
  // original occurrence was edited. Relocation needs retained textual context.
  const uniqueSupported = count === 1 && matchingContextCharacters(source, unique, anchor) >= 4;
  const start = contextCount === 1 ? contextual : uniqueSupported ? unique : -1;
  if (start < 0) return { status: count > 1 ? "ambiguous" : "stale" };
  return { status: "relocated", start, end: start + anchor.quote.length, line: lineAt(source, start) };
}
