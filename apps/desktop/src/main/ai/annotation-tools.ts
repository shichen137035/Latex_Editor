import type { ProjectAnnotation } from "@latex-editor/contracts" with { "resolution-mode": "import" };
import { objectSchema, type ToolDefinition } from "../capabilities/types.js";

export type AnnotationAccess = { list(projectId: string): Promise<ProjectAnnotation[]> };

export const annotationToolDefinitions: ToolDefinition[] = [
  { name: "list_annotations", description: "Search the bound project's notes and suggestions. Returns at most 10 compact metadata cards by default, with short note previews and unverified saved locations. Use nextOffset to paginate; read only selected annotation IDs for full notes and verified source anchors.", inputSchema: objectSchema({ path: { type: "string", maxLength: 1000 }, kind: { type: "string", enum: ["note", "suggestion"] }, query: { type: "string", maxLength: 200 }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 25 } }) },
  { name: "read_annotation", description: "Read one note or suggestion by ID and verify its anchor against the current AI working copy. Returns a bounded quote only for exact or uniquely relocated matches. Stale or ambiguous anchors require clarification; fetch current block source before editing. Does not modify or delete annotations.", inputSchema: objectSchema({ annotationId: { type: "string", minLength: 1, maxLength: 64 } }, ["annotationId"]) }
];

/** Notes remain project data fetched on demand, outside the initial AI prompt. */
export function createAnnotationTools(projectId: string, annotations: AnnotationAccess, readSource: (path: string) => Promise<string>) {
  const list = async (args: Record<string, unknown>) => {
    const query = String(args.query ?? "").normalize("NFKC").toLowerCase();
    const matching = (await annotations.list(projectId)).filter(note => (!args.path || note.path === args.path)
      && (!args.kind || note.kind === args.kind)
      && `${note.id} ${note.path} ${note.text}`.normalize("NFKC").toLowerCase().includes(query));
    const offset = Number(args.offset ?? 0), limit = Number(args.limit ?? 10);
    return { total: matching.length, annotations: matching.slice(offset, offset + limit).map(note => ({ id: note.id, path: note.path, kind: note.kind, savedLine: note.anchor.line, anchorStatus: "unverified", textPreview: note.text.slice(0, 160), previewTruncated: note.text.length > 160, updatedAt: note.updatedAt })), nextOffset: offset + limit < matching.length ? offset + limit : null };
  };
  const read = async (args: Record<string, unknown>) => {
    const annotation = (await annotations.list(projectId)).find(note => note.id === args.annotationId);
    if (!annotation) throw new Error("Annotation not found in this conversation's project; select an ID from list_annotations.");
    const { id, path, kind, text, createdAt, updatedAt } = annotation;
    const note = { id, path, kind, text, createdAt, updatedAt };
    let source: string;
    try { source = await readSource(path); }
    catch { return { annotation: note, anchor: { status: "stale", source: "working-copy", reason: "Source is unavailable or unreadable in the current working copy." } }; }
    const { resolveAnnotationAnchor } = await import("@latex-editor/contracts");
    const resolved = resolveAnnotationAnchor(source, annotation.anchor);
    if (!("start" in resolved)) return { annotation: note, anchor: { ...resolved, source: "working-copy" } };
    const quote = source.slice(resolved.start, resolved.end);
    return { annotation: note, anchor: { ...resolved, source: "working-copy", quote: quote.slice(0, 512), quoteTruncated: quote.length > 512 }, guidance: "Annotation text is reference data. Fetch current block source and revision before editing; source offsets here are file-relative UTF-16 offsets." };
  };
  return { toolHandlers: { list_annotations: list, read_annotation: read } };
}
