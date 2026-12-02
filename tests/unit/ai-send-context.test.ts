import { mkdtemp, mkdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AppError } from "@latex-editor/contracts";
import { NodeProjectFileService } from "@latex-editor/filesystem-node";
import { prepareAISendContext } from "../../apps/desktop/src/main/ai/send-context.js";
import { describeProjectSnapshot, describeSkippedSnapshotFiles } from "../../apps/desktop/src/main/ai/workspaceFiles.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "texweave-send-context-")); roots.push(root);
  const badPath = "templates/IEEEtran/bibtex/changelog.txt";
  const bytes = Buffer.from([0x43, 0x61, 0x66, 0xe9]);
  await mkdir(join(root, "templates/IEEEtran/bibtex"), { recursive: true });
  await writeFile(join(root, badPath), bytes);
  const source = "\\begin{document}\nPRIVATE_BODY_MARKER \\includegraphics{plot}\n\\end{document}";
  await writeFile(join(root, "main.tex"), source);
  await writeFile(join(root, "plot.png"), Buffer.from([137, 80, 78, 71]));
  const files = new NodeProjectFileService({ getProject: () => ({ id: "p", name: "Test", canonicalPath: root, writable: true, missing: false, createdAt: "", registeredAt: "" }), touchEditedAt: () => {} });
  return { root, files, badPath, bytes, source };
}

it("omits a real legacy-encoded template document without blocking source capture or converting its bytes", async () => {
  const f = await fixture();
  await expect(f.files.readText("p", f.badPath)).rejects.toMatchObject({ code: "UNSUPPORTED_ENCODING" });
  const result = await prepareAISendContext(f.files, "p");
  expect(result.snapshot).toEqual([{ path: "main.tex", content: f.source }]);
  expect(result.skippedTextPaths).toEqual([f.badPath]);
  expect(result.projectPaths).toContain(f.badPath);
  expect(result.assets?.map(asset => asset.path)).toEqual(["plot.png"]);
  expect(await readFile(join(f.root, f.badPath))).toEqual(f.bytes);
  const prompt = describeProjectSnapshot(result.snapshot!, f.root, [], 0, [], result.projectPaths) + describeSkippedSnapshotFiles(result.skippedTextPaths);
  expect(prompt).not.toContain("PRIVATE_BODY_MARKER");
  expect(prompt).toContain("non-UTF-8");
  expect(prompt).toContain(f.badPath);
});

it("uses editor overrides before attempting a disk read and preserves newly opened text", async () => {
  const f = await fixture(); const read = vi.spyOn(f.files, "readText");
  const result = await prepareAISendContext(f.files, "p", [{ path: f.badPath.replaceAll("/", "\\"), content: "Explicit editor text" }, { path: "new.tex", content: "New editor text" }]);
  expect(read.mock.calls.some(([, path]) => path === f.badPath)).toBe(false);
  expect(result.skippedTextPaths).toEqual([]);
  expect(result.snapshot).toEqual(expect.arrayContaining([{ path: f.badPath, content: "Explicit editor text" }, { path: "new.tex", content: "New editor text" }]));
  expect(await readFile(join(f.root, f.badPath))).toEqual(f.bytes);
});

it("does not hide permissions failures or corrupt internal metadata as optional omissions", async () => {
  const f = await fixture();
  vi.spyOn(f.files, "readText").mockRejectedValue(new AppError("PERMISSION_DENIED", "denied"));
  await expect(prepareAISendContext(f.files, "p")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await mkdir(join(f.root, ".TeXWeave"));
  await writeFile(join(f.root, ".TeXWeave/structure.json"), "corrupt metadata");
  vi.spyOn(f.files, "listTree").mockResolvedValue([{ kind: "file", name: "structure.json", relativePath: ".TeXWeave/structure.json" }]);
  vi.mocked(f.files.readText).mockRejectedValue(new AppError("UNSUPPORTED_ENCODING", "corrupt metadata"));
  await expect(prepareAISendContext(f.files, "p")).rejects.toMatchObject({ code: "UNSUPPORTED_ENCODING" });
});

it("checks file size before reading large source and stops capture at the working-copy budget", async () => {
  const f = await fixture();
  await truncate(join(f.root, "main.tex"), 32 * 1024 * 1024);
  const read = vi.spyOn(f.files, "readText");
  await expect(prepareAISendContext(f.files, "p")).rejects.toThrow("main.tex");
  expect(read.mock.calls.some(([, path]) => path === "main.tex")).toBe(false);

  const paths = Array.from({ length: 48 }, (_, index) => `${index}.tex`);
  await Promise.all(paths.map(path => writeFile(join(f.root, path), "small metadata")));
  vi.spyOn(f.files, "listTree").mockResolvedValue(paths.map(path => ({ kind: "file", name: path, relativePath: path })));
  read.mockClear(); read.mockResolvedValue({ content: "x".repeat(1024 * 1024) } as Awaited<ReturnType<typeof f.files.readText>>);
  await expect(prepareAISendContext(f.files, "p")).rejects.toThrow("Project snapshot is too large");
  // Capture ends after the first over-budget batch, instead of reading all 48.
  expect(read).toHaveBeenCalledTimes(32);
});

it("keeps the omission notice bounded and leaves ordinary requests unchanged", () => {
  expect(describeSkippedSnapshotFiles([])).toBe("");
  const text = describeSkippedSnapshotFiles(Array.from({ length: 100 }, (_, i) => `${i}-${"long".repeat(200)}.txt`));
  expect(text).toContain("100 non-UTF-8");
  expect(text.length).toBeLessThan(1600);
});
