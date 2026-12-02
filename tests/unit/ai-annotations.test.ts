import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createAnnotationAnchor, type ProjectAnnotation } from "@latex-editor/contracts";
import { closeTestCapabilities, testCapabilities } from "../capability-fixture.js";
import { createAnnotationTools } from "../../apps/desktop/src/main/ai/annotation-tools.js";
import { readWorkspaceSource } from "../../apps/desktop/src/main/ai/workspaceFiles.js";
import { AIWorkspaceService } from "../../apps/desktop/src/main/ai/ai-workspace.js";
import { createWorkspaceBlockApi } from "../../apps/desktop/src/main/ai/workspace-block-api.js";
import type { CodexAppServer } from "../../apps/desktop/src/main/ai/codex-app-server.js";
import type { CopilotChatService } from "../../apps/desktop/src/main/ai/copilot-chat.js";

const roots: string[] = [];
afterEach(async () => { closeTestCapabilities(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function rootDirectory() { const root = await mkdtemp(join(tmpdir(), "texweave-ai-annotations-")); roots.push(root); return root; }
function annotation(source: string, quote: string, id = "note-1"): ProjectAnnotation {
  const start = source.indexOf(quote);
  return { id, path: "main.tex", kind: "suggestion", text: "PRIVATE_NOTE_TEXT", anchor: createAnnotationAnchor(source, start, start + quote.length), createdAt: "2026-11-26T00:00:00Z", updatedAt: "2026-11-26T00:00:00Z" };
}

it("lists bounded annotation metadata with filters and pagination without reading source", async () => {
  const source = "PRIVATE_SOURCE_QUOTATION", readSource = vi.fn(async () => source);
  const notes = Array.from({ length: 30 }, (_, index) => ({ ...annotation(source, source, `note-${index}`), text: `${index} ${"Comment ".repeat(30)}`, kind: index % 2 ? "note" as const : "suggestion" as const }));
  const list = vi.fn(async () => notes), tools = createAnnotationTools("bound-project", { list }, readSource);
  const first = await tools.toolHandlers.list_annotations({});
  expect(first.annotations).toHaveLength(10); expect(first.nextOffset).toBe(10); expect(first.total).toBe(30);
  expect(first.annotations.every(note => note.textPreview.length <= 160 && note.anchorStatus === "unverified")).toBe(true);
  expect(JSON.stringify(first)).not.toContain(source);
  expect(JSON.stringify(first)).not.toContain(notes[0]!.text);
  const filtered = await tools.toolHandlers.list_annotations({ path: "main.tex", kind: "note", query: "comment", offset: 10, limit: 5 });
  expect(filtered.annotations).toHaveLength(5); expect(filtered.nextOffset).toBeNull(); expect(filtered.total).toBe(15);
  expect(list).toHaveBeenLastCalledWith("bound-project"); expect(readSource).not.toHaveBeenCalled();
});

it("reads only a selected note and verifies fresh exact or relocated anchors with a bounded quote", async () => {
  const quote = "x".repeat(2000), original = `Before\n${quote}\nAfter`;
  let source = original;
  const selected = annotation(source, quote), other = { ...selected, id: "other", text: "UNRELATED_PRIVATE_NOTE" };
  const list = vi.fn(async () => [selected, other]), readSource = vi.fn(async () => source);
  const tools = createAnnotationTools("p", { list }, readSource);
  const first = await tools.toolHandlers.read_annotation({ annotationId: selected.id });
  expect(first.annotation.text).toBe(selected.text);
  expect(first.anchor).toMatchObject({ status: "exact", source: "working-copy", line: 2, start: selected.anchor.start, end: selected.anchor.end, quote: quote.slice(0, 512), quoteTruncated: true });
  expect(JSON.stringify(first)).not.toContain(other.text);
  source = `Inserted\n${original}`; selected.text = "Updated note";
  const current = await tools.toolHandlers.read_annotation({ annotationId: selected.id });
  expect(current.annotation.text).toBe("Updated note"); expect(current.anchor).toMatchObject({ status: "relocated", line: 3, start: selected.anchor.start + 9 });
  expect(readSource).toHaveBeenCalledTimes(2);
  await expect(tools.toolHandlers.read_annotation({ annotationId: "foreign-project-note" })).rejects.toThrow("conversation's project");
  expect(readSource).toHaveBeenCalledTimes(2);
});

it("returns no usable source offsets or quotation for stale, ambiguous, or unreadable anchors", async () => {
  const selected = annotation("Original target text", "target"), list = async () => [selected];
  for (const [source, status] of [["Removed passage", "stale"], ["target and target", "ambiguous"]]) {
    const result = await createAnnotationTools("p", { list }, async () => source!).toolHandlers.read_annotation({ annotationId: selected.id });
    expect(result.anchor).toEqual({ status, source: "working-copy" });
    expect(JSON.stringify(result)).not.toContain('"quote"'); expect(JSON.stringify(result)).not.toContain('"start"');
  }
  const unavailable = await createAnnotationTools("p", { list }, async () => { throw new Error("missing"); }).toolHandlers.read_annotation({ annotationId: selected.id });
  expect(unavailable.anchor).toMatchObject({ status: "stale", source: "working-copy" });
  expect(unavailable.anchor).not.toHaveProperty("start");
});

it("reads one contained UTF-8 working-copy source and refuses private metadata and escaping paths", async () => {
  const root = await rootDirectory(); await mkdir(join(root, "chapters"));
  await writeFile(join(root, "chapters/article.tex"), "Current source");
  expect(await readWorkspaceSource(root, "chapters/article.tex")).toBe("Current source");
  await expect(readWorkspaceSource(root, "../outside.tex")).rejects.toThrow("Invalid project-relative");
  await expect(readWorkspaceSource(root, ".texweave/annotations.json")).rejects.toThrow("editable project text");
  await writeFile(join(root, "chapters/article.tex"), Buffer.from([0xff]));
  await expect(readWorkspaceSource(root, "chapters/article.tex")).rejects.toThrow("not valid UTF-8");
});

for (const mode of ["chat", "codex"] as const) {
  it(`${mode} exposes project-scoped annotation reads through discovery without injecting notes or requesting approval`, async () => {
    const root = await rootDirectory(), { service: capabilities, registry } = await testCapabilities(root);
    const source = "\\begin{document}\nTarget text.\n\\end{document}", note = annotation(source, "Target text.");
    const list = vi.fn(async () => [note]);
    let prompt = "", workspace = "", handlers: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {};
    const session = { sessionId: "annotation-chat", on: () => () => undefined, abort: async () => undefined, send: vi.fn(async (input: { prompt: string }) => { prompt = input.prompt; return "message"; }) };
    const codex = { onEvent: () => () => undefined, startTurn: async (input: Parameters<CodexAppServer["startTurn"]>[0]) => { prompt = input.prompt; workspace = input.cwd; handlers = input.toolHandlers!; input.onThreadReady?.("annotation-thread"); return { threadId: "annotation-thread", turnId: "annotation-turn" }; } } as unknown as CodexAppServer;
    const copilot = { releaseSession: async () => undefined, session: async (_id: unknown, _model: unknown, _newId: unknown, path: string, _effort: unknown, tools: Array<{ name: string; handler(args: Record<string, unknown>): Promise<unknown> }>) => { workspace = path; handlers = Object.fromEntries(tools.map(tool => [tool.name, tool.handler])); return session; } } as unknown as CopilotChatService;
    const service = new AIWorkspaceService({ userDataPath: root, codex, copilot, capabilities, annotations: { list }, projectExists: () => true,
      projectFiles: { resolveFilePath: async (_id, path) => join(root, "project", path) }, builtInSkillsRoot: join(root, "skills"), compileWorkspace: async () => { throw new Error("Unexpected compile"); }, setMainFile: async () => undefined,
      createBlockApi: ({ projectId, workspaceRoot }) => createWorkspaceBlockApi({ id: projectId, name: "Test", canonicalPath: workspaceRoot, writable: true, missing: false, createdAt: "", registeredAt: "" }, workspaceRoot) });
    try {
      await service.initialize(); const conversation = await service.create({ projectId: "bound-project", mode });
      await service.send({ conversationId: conversation.id, content: "Inspect a note", permissionMode: "ask", snapshot: [{ path: "main.tex", content: source }] });
      expect(prompt).not.toContain(note.text); expect(prompt).not.toContain(note.anchor.quote); expect(list).not.toHaveBeenCalled();
      const call = async (name: string, args: Record<string, unknown>) => JSON.parse(String(await handlers[name]!(args)));
      const found = await call("tw_search_capabilities", { query: "annotation suggestion" });
      expect(found.data.results.some((item: { id: string }) => item.id === "project.read_annotation")).toBe(true);
      expect(registry.get("project.read_annotation")).toMatchObject({ sideEffect: "none", scopes: ["project"], permissions: ["project.read"], namespace: "tw_annotations" });
      const notes = await call("tw_get_state", { id: "project.list_annotations", arguments: {} });
      expect(notes.ok).toBe(true); expect(notes.data.annotations[0].id).toBe(note.id);
      const selected = await call("tw_get_state", { id: "project.read_annotation", arguments: { annotationId: note.id } });
      expect(selected.ok).toBe(true); expect(selected.data.anchor.status).toBe("exact"); expect(list).toHaveBeenLastCalledWith("bound-project");
      await writeFile(join(workspace, "main.tex"), source.replace("Target text.", "Revised passage.")); note.text = "UPDATED_NOTE_TEXT";
      const stale = await call("tw_get_state", { id: "project.read_annotation", arguments: { annotationId: note.id } });
      expect(stale.data.annotation.text).toBe("UPDATED_NOTE_TEXT"); expect(stale.data.anchor.status).toBe("stale"); expect(stale.data.anchor).not.toHaveProperty("start");
      const unbound = capabilities.bind({ sessionId: "pet", origin: "pet", alive: () => true, permissionMode: () => "auto", requestApproval: async () => true, handlers: {}, skills: [], readSkill: async () => "" });
      const unavailable = JSON.parse(await unbound.toolHandlers.tw_get_state!({ id: "project.read_annotation", arguments: { annotationId: note.id } }));
      expect(unavailable.ok).toBe(false); expect(unavailable.error.code).toBe("UNAVAILABLE");
      expect(service.listApprovals("bound-project")).toEqual([]);
      expect(registry.get("project.delete_annotation")).toBeUndefined();
    } finally { await service.dispose(); }
  });
}
