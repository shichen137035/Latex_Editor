import { readFile, stat } from "node:fs/promises";
import type { AIContextSnapshotFile, ProjectTreeNode } from "@latex-editor/contracts" with { "resolution-mode": "import" };
import { collectGraphicDependencies } from "../graphic-dependencies.js";
import { isSnapshotTextPath, MAX_SNAPSHOT_BYTES, MAX_WORKSPACE_ASSET_BYTES, MAX_WORKSPACE_ASSET_COUNT, MAX_WORKSPACE_ASSET_TOTAL_BYTES, snapshotFileLimit } from "./workspaceFiles.js";

type Files = {
  listTree(projectId: string): Promise<ProjectTreeNode[]>;
  readText(projectId: string, path: string): Promise<{ content: string }>;
  resolveFilePath(projectId: string, path: string, mustExist?: boolean): Promise<string>;
};

/** Capture the project when a queued message actually starts, not while it waits. */
export async function prepareAISendContext(files: Files, projectId: string | undefined, overrides: AIContextSnapshotFile[] = []) {
  if (!projectId) return {};
  const collect = (nodes: ProjectTreeNode[]): string[] => nodes.flatMap(node => node.kind === "file" ? [node.relativePath] : node.children ? collect(node.children) : []);
  const projectPaths = collect(await files.listTree(projectId));
  const overrideMap = new Map(overrides.map(file => [file.path.replaceAll("\\", "/"), file.content]));
  const snapshot: AIContextSnapshotFile[] = [];
  const skippedTextPaths: string[] = [];
  const candidates = projectPaths.filter(isSnapshotTextPath);
  let snapshotBytes = 0;
  const append = (file: AIContextSnapshotFile) => {
    const bytes = Buffer.byteLength(file.content, "utf8");
    if (bytes > snapshotFileLimit(file.path)) throw new Error(`AI working-copy source exceeds its ${snapshotFileLimit(file.path)}-byte limit: ${file.path}`);
    if (snapshotBytes + bytes > MAX_SNAPSHOT_BYTES || snapshot.length >= 800) throw new Error("Project snapshot is too large for the AI workspace (limit: 20 MB and 800 text files).");
    snapshot.push(file); snapshotBytes += bytes;
  };
  // One legacy-encoded template document must not abort an otherwise valid
  // request. Keep its original bytes untouched and its path discoverable.
  // Bound concurrent reads instead of opening every project file at once.
  for (let start = 0; start < candidates.length; start += 16) {
    const batch = await Promise.all(candidates.slice(start, start + 16).map(async path => {
      if (overrideMap.has(path)) return { path, content: overrideMap.get(path)! };
      // Reject oversized files before readText allocates and decodes their bytes.
      const metadata = await stat(await files.resolveFilePath(projectId, path, true));
      if (metadata.size > snapshotFileLimit(path)) throw new Error(`AI working-copy source exceeds its ${snapshotFileLimit(path)}-byte limit: ${path}`);
      try { return { path, content: (await files.readText(projectId, path)).content }; }
      catch (error) {
        if (!/^\.texweave\//i.test(path) && (error as { code?: string } | null)?.code === "UNSUPPORTED_ENCODING") { skippedTextPaths.push(path); return undefined; }
        throw error;
      }
    }));
    for (const file of batch) if (file) append(file);
  }
  for (const [path, content] of overrideMap) if (!snapshot.some(file => file.path === path)) append({ path, content });
  const graphics = collectGraphicDependencies(snapshot, projectPaths);
  const assets: Array<{ path: string; content: Uint8Array }> = [];
  let omittedAssets = 0, assetBytes = 0;
  for (const path of graphics.resolved) {
    if (assets.length >= MAX_WORKSPACE_ASSET_COUNT) { omittedAssets++; continue; }
    const absolute = await files.resolveFilePath(projectId, path, true);
    const metadata = await stat(absolute);
    if (!metadata.isFile() || metadata.size > MAX_WORKSPACE_ASSET_BYTES || assetBytes + metadata.size > MAX_WORKSPACE_ASSET_TOTAL_BYTES) { omittedAssets++; continue; }
    const content = await readFile(absolute);
    assets.push({ path, content }); assetBytes += content.byteLength;
  }
  return { snapshot, assets, omittedAssets, unresolvedGraphics: graphics.unresolved, projectPaths, skippedTextPaths: skippedTextPaths.sort() };
}
