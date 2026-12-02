import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Project } from "../../packages/contracts/src/index.js";
import { createAnnotationAnchor, resolveAnnotationAnchor } from "../../packages/contracts/src/annotations.js";
import { NodeProjectFileService } from "../../packages/filesystem-node/src/index.js";
import { ProjectAnnotationService, projectAnnotationsPath } from "../../apps/desktop/src/main/project-annotations.js";
import { isAIEditableProjectPath } from "../../packages/contracts/src/ai-paths.js";
import { isSnapshotTextPath, readWorkspace } from "../../apps/desktop/src/main/ai/workspaceFiles.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "texweave-annotations-")); roots.push(root);
  const source = "\\section{Introduction}\r\nA selected sentence.\r\n";
  await writeFile(join(root, "main.tex"), source);
  const project = { id: "project", canonicalPath: root, writable: true, missing: false, name: "Paper" } as Project;
  const files = new NodeProjectFileService({ getProject: () => project, touchEditedAt: () => undefined });
  const service = new ProjectAnnotationService({ getProject: () => project, files });
  const start = source.indexOf("selected");
  const input = { path: "main.tex", kind: "note" as const, text: "Review this claim.", anchor: createAnnotationAnchor(source, start, start + "selected sentence".length) };
  return { root, source, project, files, service, input };
}

describe("annotation anchors", () => {
  it("captures UTF-16 positions, line endings and relocates a unique quotation", () => {
    const source = "😀 first\r\nselected text\nlast";
    const start = source.indexOf("selected");
    const anchor = createAnnotationAnchor(source, start, start + "selected text".length);
    expect(anchor).toMatchObject({ start: 10, line: 2, quote: "selected text" });
    expect(resolveAnnotationAnchor(source, anchor)).toEqual({ status: "exact", start, end: anchor.end, line: 2 });
    expect(resolveAnnotationAnchor("Inserted\n" + source, anchor)).toEqual({ status: "relocated", start: start + 9, end: anchor.end + 9, line: 3 });
  });

  it("uses surrounding context to distinguish repeated quotations and refuses ambiguous replacements", () => {
    const source = "One target phrase at its original location.";
    const anchor = createAnnotationAnchor(source, 4, 17);
    const moved = "target phrase elsewhere.\n" + source;
    expect(resolveAnnotationAnchor(moved, anchor)).toMatchObject({ status: "relocated", start: moved.lastIndexOf("target phrase") });
    expect(resolveAnnotationAnchor("Changed target phrase. Another target phrase.", anchor)).toEqual({ status: "ambiguous" });
    expect(resolveAnnotationAnchor("The original words were removed.", anchor)).toEqual({ status: "stale" });
    expect(() => createAnnotationAnchor(source, 4, 4)).toThrow("non-empty");
  });

  it("does not relocate an edited short quote to an unrelated surviving occurrence", () => {
    const source = "Original target x has its intended meaning.\nUnrelated variable x elsewhere.";
    const start = source.indexOf(" x ") + 1;
    const anchor = createAnnotationAnchor(source, start, start + 1);
    const changed = source.slice(0, start) + "y" + source.slice(start + 1);
    expect(resolveAnnotationAnchor(changed, anchor)).toEqual({ status: "stale" });
    const whitespace = createAnnotationAnchor(" x ", 1, 2);
    expect(resolveAnnotationAnchor("renamed y\n x ", whitespace)).toEqual({ status: "stale" });
  });

  it("relocates unique quotes with retained context after edits on either or both sides", () => {
    const source = "Original beginning around TARGET before a stable closing sentence.";
    const start = source.indexOf("TARGET");
    const anchor = createAnnotationAnchor(source, start, start + 6);
    const changes = [
      "New paragraph.\n" + source,
      source.replace("around TARGET", "around newly inserted TARGET"),
      source.replace("TARGET before", "TARGET newly inserted before"),
      "Revised opening around TARGET before a stable rewritten ending."
    ];
    for (const changed of changes) expect(resolveAnnotationAnchor(changed, anchor)).toMatchObject({ status: "relocated", start: changed.indexOf("TARGET"), end: changed.indexOf("TARGET") + 6 });
  });

  it("keeps an exact anchored position but refuses indistinguishable relocated contexts", () => {
    const passage = "a".repeat(80) + "MARK" + "b".repeat(80);
    const source = passage + "\n" + passage;
    const anchor = createAnnotationAnchor(source, 80, 84);
    expect(resolveAnnotationAnchor(source, anchor)).toEqual({ status: "exact", start: 80, end: 84, line: 1 });
    expect(resolveAnnotationAnchor("Inserted prefix.\n" + source, anchor)).toEqual({ status: "ambiguous" });
  });
});

describe("project annotation storage", () => {
  it("serializes mutations, persists after reopening and never changes the source", async () => {
    const f = await fixture();
    expect(await f.service.list(f.project.id)).toEqual([]);
    const notes = await Promise.all(Array.from({ length: 8 }, (_, index) => f.service.create(f.project.id, { ...f.input, text: `Note ${index}`, kind: index % 2 ? "suggestion" : "note" })));
    expect(await f.service.list(f.project.id)).toHaveLength(8);
    const reopened = new ProjectAnnotationService({ getProject: () => f.project, files: f.files });
    expect((await reopened.list(f.project.id))[0]).toEqual(notes[0]);
    expect((await reopened.update(f.project.id, notes[0]!.id, "Edited text")).text).toBe("Edited text");
    await reopened.remove(f.project.id, notes[1]!.id);
    await reopened.remove(f.project.id, notes[1]!.id);
    expect(await reopened.list(f.project.id)).toHaveLength(7);
    expect(await readFile(join(f.root, "main.tex"), "utf8")).toBe(f.source);
  });

  it("keeps metadata out of ordinary AI snapshots and editable workspace results", async () => {
    const f = await fixture();
    await f.service.create(f.project.id, f.input);
    expect(isAIEditableProjectPath(projectAnnotationsPath)).toBe(false);
    expect(isSnapshotTextPath(projectAnnotationsPath)).toBe(false);
    expect((await readWorkspace(f.root, true)).has(projectAnnotationsPath)).toBe(false);
  });

  it("rejects read-only mutations and invalid anchors or paths", async () => {
    const f = await fixture();
    const note = await f.service.create(f.project.id, f.input);
    for (const path of ["../outside.tex", ".texweave/settings.json", "C:/outside.tex"]) await expect(f.service.create(f.project.id, { ...f.input, path })).rejects.toThrow("path");
    await expect(f.service.create(f.project.id, { ...f.input, anchor: { ...f.input.anchor, end: 0 } })).rejects.toThrow("anchor");
    f.project.writable = false;
    expect(await f.service.list(f.project.id)).toHaveLength(1);
    await expect(f.service.create(f.project.id, f.input)).rejects.toThrow("writable");
    await expect(f.service.update(f.project.id, note.id, "New text")).rejects.toThrow("writable");
    await expect(f.service.remove(f.project.id, note.id)).rejects.toThrow("writable");
  });

  it("keeps note identities and source anchors when files and containing folders move", async () => {
    const f = await fixture();
    const note = await f.service.create(f.project.id, f.input);
    await mkdir(join(f.root, "chapters-other"));
    await writeFile(join(f.root, "chapters-other/body.tex"), f.source);
    const sibling = await f.service.create(f.project.id, { ...f.input, path: "chapters-other/body.tex" });
    const move = (from: string, to: string) => f.service.renameSource(f.project.id, from, to,
      () => f.files.renameEntry(f.project.id, from, to), () => f.files.renameEntry(f.project.id, to, from));
    await move("main.tex", "chapters/renamed.tex");
    await move("chapters", "archive");
    const notes = await f.service.list(f.project.id);
    expect(notes.find(entry => entry.id === note.id)).toMatchObject({ path: "archive/renamed.tex", anchor: note.anchor, text: note.text });
    expect(notes.find(entry => entry.id === sibling.id)).toEqual(sibling);
    expect(await readFile(join(f.root, "archive/renamed.tex"), "utf8")).toBe(f.source);
  });

  for (const published of [false, true]) {
    it(`restores source paths when the annotation update fails ${published ? "after" : "before"} publication`, async () => {
      const f = await fixture();
      const note = await f.service.create(f.project.id, f.input);
      const write = f.files.writeText.bind(f.files);
      vi.spyOn(f.files, "writeText").mockImplementationOnce(async (...args) => {
        if (published) await write(...args);
        throw new Error("Annotation update failed");
      });
      await expect(f.service.renameSource(f.project.id, "main.tex", "renamed.tex",
        () => f.files.renameEntry(f.project.id, "main.tex", "renamed.tex"),
        () => f.files.renameEntry(f.project.id, "renamed.tex", "main.tex"))).rejects.toThrow("Annotation update failed");
      expect(await readFile(join(f.root, "main.tex"), "utf8")).toBe(f.source);
      await expect(readFile(join(f.root, "renamed.tex"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await f.service.list(f.project.id)).toEqual([note]);
    });
  }

  it("leaves annotations unchanged when the source move fails", async () => {
    const f = await fixture();
    const note = await f.service.create(f.project.id, f.input);
    const undo = vi.fn(async () => undefined);
    await expect(f.service.renameSource(f.project.id, "main.tex", "renamed.tex", async () => { throw new Error("Target already exists"); }, undo)).rejects.toThrow("Target already exists");
    expect(undo).not.toHaveBeenCalled();
    expect(await f.service.list(f.project.id)).toEqual([note]);
  });

  it("preserves corrupt or newer metadata and recovers its mutation queue after a write failure", async () => {
    const f = await fixture();
    await mkdir(join(f.root, ".texweave"));
    const path = join(f.root, projectAnnotationsPath);
    await writeFile(path, "{broken JSON");
    await expect(f.service.create(f.project.id, f.input)).rejects.toThrow("invalid JSON");
    expect(await readFile(path, "utf8")).toBe("{broken JSON");
    await writeFile(path, JSON.stringify({ schemaVersion: 2, annotations: [] }));
    await expect(f.service.list(f.project.id)).rejects.toThrow("Unsupported");
    await rm(path);
    vi.spyOn(f.files, "writeText").mockRejectedValueOnce(new Error("Disk full"));
    await expect(f.service.create(f.project.id, f.input)).rejects.toThrow("Disk full");
    expect(await f.service.list(f.project.id)).toEqual([]);
    await f.service.create(f.project.id, f.input);
    expect(await f.service.list(f.project.id)).toHaveLength(1);
  });

  it("rejects metadata links that escape the project", async () => {
    const f = await fixture();
    const external = await mkdtemp(join(tmpdir(), "texweave-external-annotations-")); roots.push(external);
    await writeFile(join(external, "annotations.json"), JSON.stringify({ schemaVersion: 1, annotations: [] }));
    await symlink(external, join(f.root, ".texweave"), process.platform === "win32" ? "junction" : "dir");
    await expect(f.service.list(f.project.id)).rejects.toMatchObject({ code: "PATH_OUTSIDE_PROJECT" });
    await expect(f.service.create(f.project.id, f.input)).rejects.toMatchObject({ code: "PATH_OUTSIDE_PROJECT" });
    expect(await readFile(join(external, "annotations.json"), "utf8")).toBe(JSON.stringify({ schemaVersion: 1, annotations: [] }));
    await rm(join(f.root, ".texweave"));
    const internal = join(f.root, "linked-metadata");
    await mkdir(internal);
    await writeFile(join(internal, "annotations.json"), JSON.stringify({ schemaVersion: 1, annotations: [] }));
    await symlink(internal, join(f.root, ".texweave"), process.platform === "win32" ? "junction" : "dir");
    await expect(f.service.create(f.project.id, f.input)).rejects.toThrow("linked metadata");
    expect(await readFile(join(internal, "annotations.json"), "utf8")).toBe(JSON.stringify({ schemaVersion: 1, annotations: [] }));
  });
});
