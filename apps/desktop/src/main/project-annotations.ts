import { randomUUID } from "node:crypto";
import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AnnotationAnchor, CreateProjectAnnotationInput, Project, ProjectAnnotation } from "@latex-editor/contracts" with { "resolution-mode": "import" };

export const projectAnnotationsPath = ".texweave/annotations.json";
const maximumAnnotations = 2000;
const maximumStoreBytes = 16 * 1024 * 1024;

interface AnnotationFiles {
  readText(projectId: string, path: string): Promise<{ content: string }>;
  writeText(projectId: string, path: string, content: string): Promise<unknown>;
  resolveFilePath(projectId: string, path: string, mustExist?: boolean): Promise<string>;
}

function annotationPath(value: unknown): string {
  if (typeof value !== "string") throw new Error("An annotation must reference a project source file.");
  const path = value.replaceAll("\\", "/");
  if (!path || path.includes("\0") || /^[A-Za-z]:/.test(path) || path.startsWith("/") || path.split("/").some(part => !part || part === "." || part === ".." || [".texweave", ".latex-editor", ".git", "node_modules"].includes(part.toLowerCase()))) throw new Error("Invalid annotation source path.");
  return path;
}

function annotationText(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 20000) throw new Error("Annotation text must contain between 1 and 20000 characters.");
  return value.trim();
}

function annotationAnchor(value: unknown): AnnotationAnchor {
  if (!value || typeof value !== "object") throw new Error("Invalid annotation anchor.");
  const anchor = value as AnnotationAnchor;
  if (!Number.isSafeInteger(anchor.start) || !Number.isSafeInteger(anchor.end) || anchor.start < 0 || anchor.end <= anchor.start || typeof anchor.quote !== "string" || anchor.quote.length !== anchor.end - anchor.start || anchor.quote.length > 100000 || typeof anchor.before !== "string" || anchor.before.length > 80 || typeof anchor.after !== "string" || anchor.after.length > 80 || !Number.isSafeInteger(anchor.line) || anchor.line < 1) throw new Error("Invalid annotation anchor.");
  return { start: anchor.start, end: anchor.end, quote: anchor.quote, before: anchor.before, after: anchor.after, line: anchor.line };
}

function readAnnotation(value: unknown): ProjectAnnotation {
  if (!value || typeof value !== "object") throw new Error("Invalid project annotation.");
  const entry = value as ProjectAnnotation;
  if (typeof entry.id !== "string" || !/^[0-9a-f-]{36}$/i.test(entry.id) || !["note", "suggestion"].includes(entry.kind) || typeof entry.createdAt !== "string" || !Number.isFinite(Date.parse(entry.createdAt)) || typeof entry.updatedAt !== "string" || !Number.isFinite(Date.parse(entry.updatedAt))) throw new Error("Invalid project annotation.");
  return { id: entry.id, path: annotationPath(entry.path), kind: entry.kind, text: annotationText(entry.text), anchor: annotationAnchor(entry.anchor), createdAt: entry.createdAt, updatedAt: entry.updatedAt };
}

/** Persistent project metadata. Serial mutations reuse the atomic project-file writer. */
export class ProjectAnnotationService {
  readonly #pending = new Map<string, Promise<unknown>>();
  readonly #project: (id: string) => Project;
  readonly #files: AnnotationFiles;

  constructor(options: { getProject(id: string): Project; files: AnnotationFiles }) { this.#project = options.getProject; this.#files = options.files; }

  #run<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#pending.get(projectId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.#pending.set(projectId, next);
    void next.finally(() => { if (this.#pending.get(projectId) === next) this.#pending.delete(projectId); }).catch(() => undefined);
    return next;
  }

  async #metadataPath(projectId: string): Promise<string> {
    const resolved = await this.#files.resolveFilePath(projectId, projectAnnotationsPath, false);
    const root = this.#project(projectId).canonicalPath;
    for (const path of [join(root, ".texweave"), join(root, projectAnnotationsPath)]) {
      try {
        if ((await lstat(path)).isSymbolicLink()) throw new Error("Project annotations cannot use linked metadata files or directories.");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return resolved;
  }

  async #read(projectId: string): Promise<ProjectAnnotation[]> {
    this.#project(projectId);
    let content: string;
    try {
      const path = await this.#metadataPath(projectId);
      if ((await stat(path)).size > maximumStoreBytes) throw new Error("Project annotation metadata exceeds its size limit.");
      content = (await this.#files.readText(projectId, projectAnnotationsPath)).content;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && ["FILE_NOT_FOUND", "ENOENT"].includes(String(error.code))) return [];
      throw error;
    }
    let document: { schemaVersion?: unknown; annotations?: unknown };
    try { document = JSON.parse(content) as typeof document; } catch { throw new Error("Project annotation metadata is invalid JSON."); }
    if (!document || document.schemaVersion !== 1 || !Array.isArray(document.annotations) || document.annotations.length > maximumAnnotations) throw new Error("Unsupported or invalid project annotation metadata.");
    const annotations = document.annotations.map(readAnnotation);
    if (new Set(annotations.map(entry => entry.id)).size !== annotations.length) throw new Error("Project annotation metadata contains duplicate IDs.");
    return annotations;
  }

  #assertWritable(projectId: string): void {
    const project = this.#project(projectId);
    if (project.missing || !project.writable) throw new Error("The project must be available and writable to change annotations.");
  }

  async #write(projectId: string, annotations: ProjectAnnotation[]): Promise<void> {
    this.#assertWritable(projectId);
    const content = JSON.stringify({ schemaVersion: 1, annotations }, null, 2);
    if (Buffer.byteLength(content, "utf8") > maximumStoreBytes) throw new Error("Project annotation metadata exceeds its size limit.");
    await this.#metadataPath(projectId);
    await this.#files.writeText(projectId, projectAnnotationsPath, content);
  }

  list(projectId: string): Promise<ProjectAnnotation[]> { return this.#run(projectId, () => this.#read(projectId)); }

  create(projectId: string, input: CreateProjectAnnotationInput): Promise<ProjectAnnotation> {
    return this.#run(projectId, async () => {
      this.#assertWritable(projectId);
      if (!input || !["note", "suggestion"].includes(input.kind)) throw new Error("Invalid annotation kind.");
      const path = annotationPath(input.path), anchor = annotationAnchor(input.anchor), text = annotationText(input.text);
      const sourcePath = await this.#files.resolveFilePath(projectId, path, true);
      if (!(await stat(sourcePath)).isFile()) throw new Error("An annotation must reference a regular source file.");
      const annotations = await this.#read(projectId);
      if (annotations.length >= maximumAnnotations) throw new Error("The project annotation limit has been reached.");
      const now = new Date().toISOString();
      const annotation: ProjectAnnotation = { id: randomUUID(), path, kind: input.kind, text, anchor, createdAt: now, updatedAt: now };
      await this.#write(projectId, [...annotations, annotation]);
      return annotation;
    });
  }

  update(projectId: string, id: string, value: string): Promise<ProjectAnnotation> {
    return this.#run(projectId, async () => {
      this.#assertWritable(projectId);
      const text = annotationText(value), annotations = await this.#read(projectId);
      const index = annotations.findIndex(entry => entry.id === id);
      if (index < 0) throw new Error("Project annotation was not found.");
      const updated = { ...annotations[index]!, text, updatedAt: new Date().toISOString() };
      annotations[index] = updated;
      await this.#write(projectId, annotations);
      return updated;
    });
  }

  remove(projectId: string, id: string): Promise<void> {
    return this.#run(projectId, async () => {
      this.#assertWritable(projectId);
      const annotations = await this.#read(projectId), next = annotations.filter(entry => entry.id !== id);
      if (next.length !== annotations.length) await this.#write(projectId, next);
    });
  }

  renameSource<T>(projectId: string, fromPath: string, toPath: string, move: () => Promise<T>, undoMove: () => Promise<void>): Promise<T> {
    return this.#run(projectId, async () => {
      this.#assertWritable(projectId);
      const from = fromPath.replaceAll("\\", "/"), to = toPath.replaceAll("\\", "/");
      const key = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
      const annotations = await this.#read(projectId);
      let changed = false;
      const next = annotations.map(annotation => {
        const path = key(annotation.path), source = key(from);
        if (path !== source && !path.startsWith(source + "/")) return annotation;
        changed = true;
        return { ...annotation, path: annotationPath(to + annotation.path.slice(from.length)), updatedAt: new Date().toISOString() };
      });
      const result = await move();
      if (!changed) return result;
      try { await this.#write(projectId, next); }
      catch (error) {
        const failures = [error];
        try { await undoMove(); } catch (rollbackError) { failures.push(rollbackError); }
        // A storage error can happen after atomic publication, for example
        // while updating project timestamps. Restore that published metadata too.
        try {
          if (JSON.stringify(await this.#read(projectId)) !== JSON.stringify(annotations)) await this.#write(projectId, annotations);
        } catch (rollbackError) { failures.push(rollbackError); }
        if (failures.length > 1) throw new AggregateError(failures, "The source move or annotation update could not be fully restored. Check the source paths and project annotations before retrying.");
        throw error;
      }
      return result;
    });
  }
}
