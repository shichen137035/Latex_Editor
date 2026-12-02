import { consolidateProjectMetadata, resolveSafeProjectPath } from "@latex-editor/filesystem-node";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, readdirSync, statSync } from "node:fs";
import { access, appendFile, copyFile, mkdir, open, readFile, readdir, realpath, rm, stat, utimes } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  AppError, type CompileInput, type CompileResult, type CompilerProfile, type Project, type ToolchainStatus, type LatexToolchain, type ToolStatus
} from "@latex-editor/contracts";
import { parseLatexDiagnostics } from "@latex-editor/diagnostics";
import type { Clock, IdGenerator } from "@latex-editor/domain";
import { findSyncTexData, syncTexDirectories } from "./synctex-data.js";
import { documentOutputDirectory, targetOutputArguments } from "./output.js";
import { externalDocumentPlan } from "./document-dependencies.js";
import { readRecorderInputs } from "./recorder.js";
export { readRecorderDependencies } from "./recorder.js";
export { findSyncTexData, syncTexDirectories, type SyncTexData } from "./synctex-data.js";
export { documentOutputDirectory, pruneStaleDocumentOutputs } from "./output.js";

const maximumTailLength = 64 * 1024;
const maximumTimeoutMs = 300_000;
const maximumReadableLogBytes = 32 * 1024 * 1024;
const maximumDiagnosticLogBytes = 8 * 1024 * 1024;

async function readDiagnosticLog(path: string): Promise<{ content: string; truncated: boolean }> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    if (size <= maximumDiagnosticLogBytes) {
      const buffer = Buffer.alloc(size);
      const { bytesRead } = await file.read(buffer, 0, size, 0);
      return { content: buffer.subarray(0, bytesRead).toString("utf8"), truncated: false };
    }
    const half = maximumDiagnosticLogBytes / 2;
    const head = Buffer.alloc(half), tail = Buffer.alloc(half);
    const first = await file.read(head, 0, half, 0);
    const last = await file.read(tail, 0, half, size - half);
    return { content: head.subarray(0, first.bytesRead).toString("utf8") + "\n[Middle of oversized diagnostic log omitted]\n" + tail.subarray(0, last.bytesRead).toString("utf8"), truncated: true };
  } finally { await file.close(); }
}

const delimiter = process.platform === "win32" ? ";" : ":";

/** Common locations are needed because Windows GUI apps may keep the PATH
 * captured when Explorer started, even after MiKTeX/TeX Live updates it. */
export function windowsLatexPathCandidates(environment: NodeJS.ProcessEnv = process.env): string[] {
  const local = environment.LOCALAPPDATA;
  const roaming = environment.APPDATA;
  const programFiles = environment.ProgramFiles ?? environment.PROGRAMFILES ?? "C:\\Program Files";
  const programFilesX86 = environment["ProgramFiles(x86)"] ?? environment.PROGRAMFILES_X86 ?? "C:\\Program Files (x86)";
  const candidates = [
    ...(local ? [`${local}\\Programs\\MiKTeX\\miktex\\bin\\x64`, `${local}\\Programs\\MiKTeX\\miktex\\bin`] : []),
    `${programFiles}\\MiKTeX\\miktex\\bin\\x64`, `${programFiles}\\MiKTeX\\miktex\\bin`,
    `${programFilesX86}\\MiKTeX\\miktex\\bin\\x64`, `${programFilesX86}\\MiKTeX\\miktex\\bin`,
    ...(roaming ? [`${roaming}\\TinyTeX\\bin\\windows`] : []),
    ...(roaming ? [`${roaming}\\TeXWeave\\tools\\TinyTeX\\bin\\windows`, `${roaming}\\TeXWeave\\tools\\TinyTeX\\tlpkg\\tlperl\\bin`, `${roaming}\\TeXWeave\\tools\\MiKTeX\\texmfs\\install\\miktex\\bin\\x64`] : []),
    "C:\\Strawberry\\perl\\bin", "C:\\Strawberry\\c\\bin"
  ];
  const texLiveRoot = "C:\\texlive";
  if (existsSync(texLiveRoot)) {
    try {
      const versions = readdirSync(texLiveRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^\d{4}$/.test(entry.name))
        .map((entry) => entry.name)
        .sort((left, right) => right.localeCompare(left));
      candidates.push(...versions.map((version) => `${texLiveRoot}\\${version}\\bin\\windows`));
    } catch { /* An unreadable optional TeX Live root must not block compilation. */ }
  }
  return candidates;
}

export function compilerEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return base;
  const pathKeys = Object.keys(base).filter((key) => key.toLocaleLowerCase() === "path");
  const inheritedPath = pathKeys.map((key) => base[key] ?? "").find(Boolean) ?? "";
  const discovered = windowsLatexPathCandidates(base).filter(existsSync);
  const unique = [...new Set([...discovered, ...inheritedPath.split(delimiter)].filter(Boolean).map((entry) => entry.replace(/[\\/]+$/, "")))];
  // Avoid differently-cased PATH keys: child_process may otherwise select a
  // stale value when converting the environment block on Windows.
  const result = { ...base };
  for (const key of pathKeys) delete result[key];
  result.PATH = unique.join(delimiter);
  return result;
}

export interface CompilerProjectPort {
  getProject(projectId: string): Project;
}

/** Resolve related tools together; returned machine paths never enter a project file. */
type DetectedTool = "latexmk" | "pdflatex" | "xelatex" | "lualatex" | "bibtex" | "biber" | "makeindex";

async function inspectExecutable(executable: string, env: NodeJS.ProcessEnv): Promise<{ ok: boolean; version?: string; error?: string }> {
  env = environmentWithToolRuntime(executable, env);
  const output = await new Promise<{ code: number | null; text: string }>((done) => {
    const child = spawn(executable, ["--version"], { shell: false, windowsHide: true, env });
    let text = "";
    child.stdout.on("data", (chunk: Buffer) => { text = appendTail(text, chunk); });
    child.stderr.on("data", (chunk: Buffer) => { text = appendTail(text, chunk); });
    const timer = setTimeout(() => { child.kill(); done({ code: null, text }); }, 5000);
    child.once("error", error => { clearTimeout(timer); done({ code: null, text: text || error.message }); });
    child.once("close", (code) => { clearTimeout(timer); done({ code, text }); });
  });
  const version = output.text.match(/\bVersion[ :]+(\d+(?:\.\d+)+)/i)?.[1] ?? output.text.match(/\b\d{4}(?:\.\d+)*\b|\b\d+\.\d+(?:\.\d+)*\b/)?.[0];
  // TeX Live MakeIndex has no --version option; its usage response confirms
  // that the executable runs. MiKTeX supports --version and returns zero.
  const makeindexUsage = /^(?:makeindex)(?:\.exe)?$/i.test(basename(executable)) && output.code === 1 && /Usage: makeindex\s/.test(output.text);
  return { ok: output.code === 0 || makeindexUsage, ...(version ? { version } : {}), error: output.text.trim().slice(-1200) || `Executable check failed (${output.code ?? "timeout"}).` };
}

/** Accept the distribution root as well as its bin folder or an executable. */
function installationDirectories(preferred: string): string[] {
  const path = preferred.trim().replace(/^"(.*)"$/, "$1");
  let root = path;
  try { if (statSync(path).isFile()) root = dirname(path); }
  catch { if (/\.exe$/i.test(path)) root = dirname(path); }
  const bins = (base: string) => [base, resolve(base, "bin/windows"), resolve(base, "bin/win32"), resolve(base, "miktex/bin/x64"), resolve(base, "miktex/bin"), resolve(base, "texmfs/install/miktex/bin/x64")];
  let versions: string[] = [];
  try { versions = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d{4}$/.test(entry.name)).map(entry => entry.name).sort().reverse(); } catch { /* Missing or unreadable optional roots are reported by tool checks. */ }
  return [...bins(root), ...versions.flatMap(version => bins(resolve(root, version)))];
}

function toolDirectories(preferred: string | undefined, env: NodeJS.ProcessEnv): string[] {
  const pathValue = env.PATH ?? env.Path ?? "";
  return [...new Set([
    ...(preferred && isAbsolute(preferred) ? installationDirectories(preferred) : []),
    ...pathValue.split(delimiter),
    ...(process.platform === "win32" ? windowsLatexPathCandidates(env) : [])
  ].map(value => value.trim().replace(/^"(.*)"$/, "$1")).filter((value) => value && isAbsolute(value)).map((value) => value.replace(/[\\/]+$/, "")))];
}

/** Detect every useful LaTeX capability independently; latexmk is no longer the only success condition. */
async function inspectToolchain(preferred?: string): Promise<LatexToolchain> {
  preferred = preferred?.trim().replace(/^"(.*)"$/, "$1");
  const env = compilerEnvironment();
  const pathValue = env.PATH ?? env.Path ?? "";
  const extension = process.platform === "win32" ? ".exe" : "";
  const names: DetectedTool[] = ["latexmk", "pdflatex", "xelatex", "lualatex", "bibtex", "biber", "makeindex"];
  const directories = toolDirectories(preferred, env);
  // Select one installation before resolving tools. Filling a missing Biber or
  // engine from another distribution silently creates an incompatible mixture.
  const preferredDirectories = preferred && isAbsolute(preferred) ? installationDirectories(preferred) : undefined;
  const directory = (preferredDirectories ?? directories).find(candidate =>
    (["pdflatex", "xelatex", "lualatex", "latexmk"] as const).some(name => existsSync(resolve(candidate, `${name}${extension}`)))) ?? preferredDirectories?.[0];
  const paths = Object.fromEntries(names.map(name => [name,
    directory && existsSync(resolve(directory, `${name}${extension}`)) ? resolve(directory, `${name}${extension}`) : undefined
  ])) as Partial<Record<DetectedTool, string>>;
  const checks = await Promise.all(names.map(async (name) => [name, paths[name] ? await inspectExecutable(paths[name]!, { ...env, PATH: [dirname(paths[name]!), pathValue].join(delimiter) }) : { ok: false }] as const));
  const results = new Map(checks);
  const versions = new Map(checks.map(([name, result]) => [name, result.version]));
  const compiler = paths.pdflatex ?? paths.xelatex ?? paths.lualatex;
  const compilerUsable = (["pdflatex", "xelatex", "lualatex"] as const).some((name) => results.get(name)?.ok);
  const overallStatus = !compilerUsable ? "unavailable" : !results.get("latexmk")?.ok ? "limited" : "ready";
  const sourceDirectory = paths.latexmk ?? compiler ?? paths.bibtex ?? paths.biber ?? paths.makeindex;
  const sourceBin = sourceDirectory ? dirname(sourceDirectory) : undefined;
  const distribution = sourceBin && existsSync(resolve(sourceBin, "miktex.exe")) ? "miktex"
    : sourceBin && existsSync(resolve(sourceBin, process.platform === "win32" ? "tlmgr.bat" : "tlmgr")) ? "texlive"
    : sourceDirectory && /miktex/i.test(sourceDirectory) ? "miktex" : sourceDirectory && /texlive|tinytex/i.test(sourceDirectory) ? "texlive" : "unknown";
  const version = versions.get("latexmk") ?? (compiler === paths.pdflatex ? versions.get("pdflatex") : compiler === paths.xelatex ? versions.get("xelatex") : versions.get("lualatex"));
  const toolStatus = (name: DetectedTool): ToolStatus => {
    const executablePath = paths[name];
    if (executablePath === undefined) return { status: "missing", source: "unknown" };
    const result = results.get(name);
    if (!result?.ok) return { status: "broken", executablePath, source: "detected", ...(result && "error" in result ? { error: String(result.error) } : {}) };
    return { status: "ready", executablePath, ...(result.version === undefined ? {} : { version: result.version }), source: "detected" };
  };
  return {
    distribution,
    ...(version ? { version } : {}),
    ...(sourceDirectory ? { binDirectory: dirname(sourceDirectory) } : {}),
    ...Object.fromEntries(names.filter((name) => paths[name] !== undefined).map((name) => [name, paths[name]])),
    available: overallStatus === "ready",
    overallStatus,
    environment: {
      distribution: sourceDirectory ? { type: distribution, ...(version ? { version } : {}) } : null,
      pdflatex: toolStatus("pdflatex"), xelatex: toolStatus("xelatex"), lualatex: toolStatus("lualatex"),
      latexmk: toolStatus("latexmk"), bibtex: toolStatus("bibtex"), biber: toolStatus("biber"), makeindex: toolStatus("makeindex"),
      overallStatus
    },
    detectedAt: new Date().toISOString()
  };
}

export async function discoverToolchain(preferred?: string): Promise<LatexToolchain> {
  if (preferred) return inspectToolchain(preferred);
  const extension = process.platform === "win32" ? ".exe" : "";
  const candidates = toolDirectories(undefined, compilerEnvironment()).filter(directory =>
    ["pdflatex", "xelatex", "lualatex", "latexmk"].some(name => existsSync(resolve(directory, name + extension))));
  let fallback: LatexToolchain | undefined;
  for (const directory of candidates) {
    const detected = await inspectToolchain(directory);
    if (detected.overallStatus === "ready") return detected;
    if (!fallback || detected.overallStatus === "limited") fallback = detected;
  }
  return fallback ?? inspectToolchain();
}

/** Recheck saved machine paths, falling back only when that installation cannot run. */
export async function rediscoverToolchain(preferred?: string): Promise<LatexToolchain> {
  const detected = await discoverToolchain(preferred);
  return preferred && detected.overallStatus === "unavailable" ? discoverToolchain() : detected;
}

/** Portable TeX Live carries the Perl runtime used by latexmk in its own tree. */
export function environmentWithToolRuntime(executable: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!isAbsolute(executable)) return env;
  const bin = dirname(executable);
  const perl = [resolve(bin, "../../tlpkg/tlperl/bin"), resolve(bin, "../../../../../tlpkg/tlperl/bin")].find(candidate => existsSync(resolve(candidate, "perl.exe")));
  const result = { ...env };
  const inherited = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  // latexmk starts engines and bibliography tools by name. Remove competing
  // Windows TeX bin folders so a missing helper fails instead of crossing into
  // another distribution; retain system utilities and standalone Perl.
  const searchPath = process.platform === "win32" ? inherited.split(delimiter).filter(entry =>
    resolve(entry).toLowerCase() === resolve(bin).toLowerCase()
    || !["pdflatex", "xelatex", "lualatex", "latexmk", "biber", "bibtex", "makeindex"].some(tool => existsSync(resolve(entry, `${tool}.exe`))))
    .join(delimiter) : inherited;
  for (const key of Object.keys(result)) if (key.toLowerCase() === "path") delete result[key];
  result.PATH = [...new Set([bin, ...(process.platform === "win32" && perl !== undefined ? [perl] : []), ...searchPath.split(delimiter)].filter(Boolean))].join(delimiter);
  if (process.platform === "win32" && perl !== undefined) {
    for (const key of Object.keys(result)) if (key === "LANG" || key.startsWith("LC_")) delete result[key];
  }
  return result;
}

function profileEnvironment(executable: string): NodeJS.ProcessEnv {
  return environmentWithToolRuntime(executable, compilerEnvironment());
}

export interface CompilerFilePort {
  resolveFilePath(projectId: string, relativePath: string, mustExist?: boolean): Promise<string>;
}

export interface CompilerProfilePort {
  getCompilerProfile(profileId?: string): CompilerProfile;
}

export interface MissingPackageRepairRequest { executable: string; files: string[]; signal: AbortSignal; output: (text: string) => void }
export type MissingPackageRepair = (request: MissingPackageRepairRequest) => Promise<boolean>;
const installableFile = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,150}\.(?:sty|cls|bst|def|clo|fd|bbx|cbx|lbx|tfm|ofm|vf|enc)$/i;
export function missingPackageFiles(result: CompileResult): string[] {
  return [...new Set(result.diagnostics.filter(item => item.code === "MISSING_FILE").flatMap(item => {
    const file = /Required file or package not found:\s*(.+)$/.exec(item.message)?.[1]?.trim();
    return file && installableFile.test(file) ? [file] : [];
  }))];
}

interface ActiveCompilation {
  child: ChildProcessWithoutNullStreams;
  requestedState?: "cancelled" | "timedOut";
}

function appendTail(current: string, chunk: Buffer): string {
  const next = current + chunk.toString("utf8");
  return next.length <= maximumTailLength ? next : next.slice(-maximumTailLength);
}

async function terminateProcessTree(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.pid === undefined || child.killed) return;
  if (process.platform === "win32") {
    await new Promise<void>((done) => {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true });
      killer.once("exit", () => done());
      killer.once("error", () => { child.kill("SIGKILL"); done(); });
    });
  } else {
    child.kill("SIGTERM");
    setTimeout(() => { if (!child.killed) child.kill("SIGKILL"); }, 2_000).unref();
  }
}

/**
 * latexmk 进程 adapter：参数数组 + shell:false，编译发生在 CLI/main 侧而非 renderer。
 */
export class LatexmkCompilerService {
  readonly #projects: CompilerProjectPort;
  readonly #files: CompilerFilePort;
  readonly #profiles: CompilerProfilePort;
  readonly #clock: Clock;
  readonly #ids: IdGenerator;
  readonly #repairMissingPackages: MissingPackageRepair | undefined;
  readonly #repairControllers = new Map<string, AbortController>();
  readonly #active = new Map<string, ActiveCompilation>();
  readonly #rootQueues = new Map<string, Promise<unknown>>();
  readonly #latestArtifacts = new Map<string, { root: string; logId: string; pdfId?: string }>();
  readonly #inFlightArtifacts = new Map<string, string>();

  get busy(): boolean { return this.#rootQueues.size > 0 || this.#active.size > 0 || this.#inFlightArtifacts.size > 0; }

  clearArtifactCache(): void {
    if (this.busy) throw new Error("Compilation is still running.");
    this.#latestArtifacts.clear();
  }

  constructor(dependencies: {
    projects: CompilerProjectPort;
    files: CompilerFilePort;
    profiles: CompilerProfilePort;
    clock: Clock;
    ids?: IdGenerator;
    repairMissingPackages?: MissingPackageRepair;
  }) {
    this.#projects = dependencies.projects;
    this.#files = dependencies.files;
    this.#profiles = dependencies.profiles;
    this.#clock = dependencies.clock;
    this.#repairMissingPackages = dependencies.repairMissingPackages;
    this.#ids = dependencies.ids ?? { next: randomUUID };
  }

  async detectToolchain(): Promise<ToolchainStatus> {
    const profile = this.#profiles.getCompilerProfile();
    const environment = profileEnvironment(profile.executable);
    const locator = process.platform === "win32" ? "where.exe" : "which";
    const located = isAbsolute(profile.executable) ? existsSync(profile.executable) : await new Promise<boolean>((done) => {
      const child = spawn(locator, [profile.executable], { shell: false, windowsHide: true, env: environment });
      const timer = setTimeout(() => { child.kill(); done(false); }, 5000);
      child.once("error", () => { clearTimeout(timer); done(false); });
      child.once("exit", (code) => { clearTimeout(timer); done(code === 0); });
    });
    if (!located) return { available: false, executable: profile.executable, error: "Executable was not found on PATH" };
    const versionCheck = await new Promise<{ code: number | null; output: string }>((done) => {
      const child = spawn(profile.executable, ["-v"], { shell: false, windowsHide: true, env: environment });
      let output = "";
      const timer = setTimeout(() => { child.kill(); done({ code: null, output: "latexmk version check timed out. Recheck the LaTeX installation and required runtimes." }); }, 5000);
      child.stdout.on("data", (chunk: Buffer) => { output = appendTail(output, chunk); });
      child.stderr.on("data", (chunk: Buffer) => { output = appendTail(output, chunk); });
      child.once("error", (error) => { clearTimeout(timer); done({ code: null, output: error.message }); });
      child.once("exit", (code) => { clearTimeout(timer); done({ code, output }); });
    });
    const version = versionCheck.output.split(/\r?\n/).find((line) => /Latexmk|Version/i.test(line))?.trim();
    if (versionCheck.code !== 0) {
      return {
        available: false,
        executable: profile.executable,
        error: versionCheck.output.trim() || `Version check exited with code ${versionCheck.code ?? "unknown"}`
      };
    }
    return { available: true, executable: profile.executable, ...(version === undefined ? {} : { version }) };
  }

  async compile(input: CompileInput): Promise<CompileResult> {
    const project = this.#projects.getProject(input.projectId);
    if (project.missing) throw new AppError("PROJECT_PATH_MISSING", `Project folder is missing: ${project.canonicalPath}`);
    const mainFile = input.mainFile ?? project.mainFile;
    if (mainFile === undefined) throw new AppError("MAIN_FILE_NOT_SET", "No LaTeX main file is configured");
    await this.#files.resolveFilePath(project.id, mainFile, true);
    await consolidateProjectMetadata(project.canonicalPath);
    const outputDirectory = documentOutputDirectory(project.canonicalPath, mainFile, project.mainFile);
    if (outputDirectory !== project.canonicalPath) await this.#files.resolveFilePath(project.id, relative(project.canonicalPath, outputDirectory), false);
    return this.#compileAtRoot(project.canonicalPath, mainFile, { ...input, outputDirectory, ...(project.mainFile ? { projectMain: project.mainFile } : {}) });
  }

  /** Compile an AI snapshot with the same configured engine and diagnostics, without registering it as a user project. */
  async compileWorkspace(input: { workspaceRoot: string; mainFile: string; engine?: CompileInput["engine"]; timeoutMs?: number }): Promise<CompileResult> {
    const root = resolve(input.workspaceRoot);
    const mainFile = input.mainFile.replaceAll("\\", "/");
    const sourcePath = resolve(root, mainFile);
    const relativePath = relative(root, sourcePath);
    if (!mainFile || isAbsolute(mainFile) || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
      throw new AppError("INVALID_RELATIVE_PATH", "The main TeX file must be inside the AI working copy.");
    }
    if (extname(sourcePath).toLowerCase() !== ".tex") throw new AppError("MAIN_FILE_NOT_SET", "The AI working-copy main file must be a .tex file.");
    try {
      const [rootPath, sourceRealPath] = await Promise.all([realpath(root), realpath(sourcePath)]);
      const realRelative = relative(rootPath, sourceRealPath);
      if (!realRelative || realRelative === ".." || realRelative.startsWith(`..${sep}`) || isAbsolute(realRelative)) {
        throw new AppError("INVALID_RELATIVE_PATH", "The main TeX file resolves outside the AI working copy.");
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError("FILE_NOT_FOUND", `Could not open the AI working-copy main file: ${mainFile}`, { cause: error });
    }
    return this.#compileAtRoot(root, mainFile, input);
  }

  async readLog(projectId: string, compilationId: string): Promise<string> {
    if (!/^[0-9a-f-]{36}$/i.test(compilationId)) throw new AppError("INVALID_RELATIVE_PATH", "Invalid compilation id");
    const logPath = await this.#files.resolveFilePath(projectId, `.texweave/build/${compilationId}.log`, true);
    const metadata = await stat(logPath);
    if (!metadata.isFile()) throw new AppError("FILE_NOT_FOUND", "Compilation log is unavailable");
    if (metadata.size > maximumReadableLogBytes) throw new AppError("RESOURCE_SCHEMA_INVALID", "Compilation log is larger than the 32 MB viewing limit");
    return readFile(logPath, "utf8");
  }

  async retainPublishedLog(root: string, mainFile: string, compilationId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(compilationId)) return;
    const normalizedRoot = resolve(root), key = `${normalizedRoot}\0${mainFile}`;
    const previous = this.#latestArtifacts.get(key);
    this.#latestArtifacts.set(key, { root: normalizedRoot, logId: compilationId, ...(previous?.pdfId ? { pdfId: previous.pdfId } : {}) });
    if (previous && previous.logId !== compilationId) {
      try { await rm(resolve(normalizedRoot, ".texweave", "build", `${previous.logId}.log`), { force: true }); }
      catch { /* Removing a superseded log is best-effort. */ }
    }
  }

  async pruneBuildArtifacts(root: string): Promise<void> {
    const normalizedRoot = resolve(root);
    let directory: string;
    try { directory = await resolveSafeProjectPath(normalizedRoot, ".texweave/build", true); }
    catch (error) {
      if (error instanceof AppError && error.code === "FILE_NOT_FOUND") return;
      throw error;
    }
    let names: string[];
    try { names = await readdir(directory); }
    catch { return; }
    const current = [...this.#latestArtifacts.values()].filter(item => item.root === normalizedRoot);
    const inFlightIds = [...this.#inFlightArtifacts].filter(([, artifactRoot]) => artifactRoot === normalizedRoot).map(([id]) => id);
    const retainedLogIds = new Set([...current.map(item => item.logId), ...inFlightIds]);
    const retainedPdfIds = new Set([...current.flatMap(item => item.pdfId ? [item.pdfId] : []), ...inFlightIds]);
    const logs = names.filter(name => /^[0-9a-f-]{36}\.log$/i.test(name) && !retainedLogIds.has(name.slice(0, -4)));
    await Promise.all(logs.map(name => rm(resolve(directory, name), { force: true }).catch(() => undefined)));
    const pdfs = await Promise.all(names.filter(name => /^[0-9a-f-]{36}\.pdf$/i.test(name) && !retainedPdfIds.has(name.slice(0, -4))).map(async name => {
      try { return { name, modified: (await stat(resolve(directory, name))).mtimeMs }; }
      catch { return undefined; }
    }));
    const stalePdfs = pdfs.filter((item): item is { name: string; modified: number } => item !== undefined)
      .sort((left, right) => right.modified - left.modified).slice(8);
    await Promise.all(stalePdfs.map(item => rm(resolve(directory, item.name), { force: true }).catch(() => undefined)));
  }

  async #compileAtRoot(root: string, mainFile: string, input: { engine?: CompileInput["engine"]; timeoutMs?: number; outputDirectory?: string; projectId?: string; projectMain?: string }): Promise<CompileResult> {
    const key = await realpath(root);
    const previous = this.#rootQueues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const resolveLocal = async (path: string, exists = true) => {
        if (input.projectId) return this.#files.resolveFilePath(input.projectId, path, exists);
        const absolute = resolve(root, path), local = relative(root, absolute);
        if (isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) throw new Error("Document dependency is outside the workspace");
        // Resolve existing ancestors too, so a symlink cannot redirect outputs.
        let ancestor = exists ? absolute : dirname(absolute), canonical: string;
        for (;;) {
          try { canonical = await realpath(ancestor); break; }
          catch (error) {
            if (exists || (error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(ancestor) === ancestor) throw error;
            ancestor = dirname(ancestor);
          }
        }
        const canonicalLocal = relative(key, canonical);
        if (isAbsolute(canonicalLocal) || canonicalLocal === ".." || canonicalLocal.startsWith(`..${sep}`)) throw new Error("Document dependency is outside the workspace");
        return absolute;
      };
      const plan = await externalDocumentPlan(mainFile, async path => {
        try { return await readFile(await resolveLocal(path), "utf8"); }
        catch { return undefined; }
      });
      let result: CompileResult | undefined;
      for (const document of plan) {
        const outputDirectory = document === mainFile ? input.outputDirectory ?? root
          : documentOutputDirectory(root, document, input.projectMain ?? mainFile);
        if (outputDirectory !== root) await resolveLocal(relative(root, outputDirectory), false);
        result = await this.#runAtRoot(root, document, { ...input, outputDirectory });
        if (result.status !== "succeeded") return document === mainFile ? result : {
          ...result, mainFile,
          diagnostics: [{ severity: "error" as const, source: "system" as const, file: document, message: `External document could not be compiled: ${document}` }, ...result.diagnostics]
        };
        // xr reads the public .aux next to the referenced source. Keep all other
        // secondary build artifacts isolated, and publish its PDF alongside it.
        const stem = basename(document, extname(document));
        const sourceDirectory = dirname(document);
        const auxQueue = [`${stem}.aux`], seenAux = new Set<string>();
        while (auxQueue.length) {
          const aux = auxQueue.shift()!;
          if (seenAux.has(aux)) continue;
          seenAux.add(aux);
          const from = resolve(outputDirectory, aux);
          const local = relative(outputDirectory, from);
          if (isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) continue;
          let content: string;
          try { content = await readFile(from, "utf8"); } catch { continue; }
          const to = await resolveLocal(relative(root, resolve(root, aux === `${stem}.aux` ? `${sourceDirectory}/${aux}` : aux)), false);
          if (from !== to) await copyFile(from, to);
          for (const match of content.matchAll(/\\@input\{([^{}]+\.aux)\}/g)) auxQueue.push(match[1]!);
        }
        if (outputDirectory !== root && result.pdfPath) {
          const target = await resolveLocal(relative(root, resolve(root, sourceDirectory, `${stem}.pdf`)), false);
          await copyFile(result.pdfArtifactPath ?? result.pdfPath, target);
        }
      }
      return result!;
    });
    this.#rootQueues.set(key, next);
    try { return await next; }
    finally { if (this.#rootQueues.get(key) === next) this.#rootQueues.delete(key); }
  }

  async #runAtRoot(root: string, mainFile: string, input: { engine?: CompileInput["engine"]; timeoutMs?: number; outputDirectory?: string }): Promise<CompileResult> {
    const compilationId = this.#ids.next();
    this.#inFlightArtifacts.set(compilationId, resolve(root));
    const controller = new AbortController(); this.#repairControllers.set(compilationId, controller);
    const started = this.#clock.now();
    let repairLog = "";
    try {
      let result = await this.#executeCompilation(root, mainFile, input, compilationId, controller.signal);
      const attempted = new Set<string>();
      for (let attempt = 0; attempt < 20 && result.status === "failed" && this.#repairMissingPackages; attempt++) {
        const files = missingPackageFiles(result).filter(file => !attempted.has(file));
        if (!files.length || controller.signal.aborted) break;
        files.forEach(file => attempted.add(file));
        try {
          const repaired = await this.#repairMissingPackages({ executable: this.#profiles.getCompilerProfile().executable, files, signal: controller.signal,
            output: text => { repairLog = (repairLog + text).slice(-16000); } });
          if (!repaired) break;
          controller.signal.throwIfAborted();
          result = await this.#executeCompilation(root, mainFile, { ...input, forceRebuild: true }, compilationId, controller.signal);
        } catch (error) {
          const cancelled = controller.signal.aborted || /^(?:LaTeX package )?Installation cancelled\.?$/i.test(error instanceof Error ? error.message : String(error));
          if (cancelled) result = { ...result, status: "cancelled", exitCode: null };
          else result.diagnostics.push({ severity: "error", source: "system", category: "package", code: "PACKAGE_INSTALL_FAILED", message: `Automatic TeX Live package installation failed: ${error instanceof Error ? error.message : String(error)}` });
          break;
        }
      }
      if (controller.signal.aborted) result = { ...result, status: "cancelled", exitCode: null };
      if (repairLog) {
        result.stdoutTail = (result.stdoutTail + "\n" + repairLog).slice(-maximumTailLength);
        if (result.logPath) await appendFile(result.logPath, "\n" + repairLog);
      }
      return result;
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      const finished = this.#clock.now();
      return { compilationId, mainFile, status: "cancelled", exitCode: null, startedAt: started.toISOString(), finishedAt: finished.toISOString(),
        durationMs: Math.max(0, finished.getTime() - started.getTime()), stdoutTail: repairLog, stderrTail: "",
        diagnostics: [{ severity: "info", source: "system", category: "build", code: "COMPILATION_CANCELLED", message: "Compilation was cancelled" }] };
    } finally { this.#repairControllers.delete(compilationId); this.#inFlightArtifacts.delete(compilationId); }
  }

  async #executeCompilation(root: string, mainFile: string, input: { engine?: CompileInput["engine"]; timeoutMs?: number; outputDirectory?: string; forceRebuild?: boolean }, compilationId: string, signal: AbortSignal): Promise<CompileResult> {
    // Reject shell escape even if a profile was edited outside the resource manager.

    const profile = this.#profiles.getCompilerProfile();
    if (profile.arguments.some((argument) => argument === "-shell-escape" || argument === "--shell-escape")) {
      throw new AppError("RESOURCE_SCHEMA_INVALID", "Shell escape is forbidden in compiler profiles");
    }
    const toolchain = await this.detectToolchain();
    signal.throwIfAborted();
    if (!toolchain.available) {
      throw new AppError("TOOLCHAIN_NOT_FOUND", toolchain.error ?? `latexmk was not found: ${profile.executable}`, {
        details: { executable: profile.executable }
      });
    }

    const started = this.#clock.now();
    const buildLogDirectory = await resolveSafeProjectPath(root, ".texweave/build", false);
    await mkdir(buildLogDirectory, { recursive: true });
    const logPath = resolve(buildLogDirectory, `${compilationId}.log`);
    const engineFlag = input.engine === "xelatex" ? "-xelatex" : input.engine === "lualatex" ? "-lualatex" : "-pdf";
    const outputDirectory = input.outputDirectory ?? root;
    await mkdir(outputDirectory, { recursive: true });
    const profileArguments = outputDirectory !== root ? targetOutputArguments(profile.arguments, outputDirectory) : profile.arguments;
    const args = profileArguments.filter((arg) => !["-pdf", "-xelatex", "-lualatex"].includes(arg) && !/^--?synctex=/i.test(arg));
    if (!args.some((arg) => arg.toLowerCase() === "-file-line-error")) args.push("-file-line-error");
    if (!args.some((arg) => arg.toLowerCase().startsWith("-interaction="))) args.push("-interaction=nonstopmode");
    args.push("-synctex=1");
    if (input.forceRebuild && !args.includes("-g")) args.push("-g");
    const expectedPdf = resolve(outputDirectory, `${basename(mainFile, extname(mainFile))}.pdf`);
    // latexmk does not track missing SyncTeX output as a reason to rerun TeX.
    // -g preserves bibliography/aux files while regenerating this build result.
    if (existsSync(expectedPdf) && (await findSyncTexData(expectedPdf, outputDirectory !== root ? [] : syncTexDirectories(root, mainFile, args))).state !== "ready" && !args.includes("-g") && !args.includes("-gg")) args.push("-g");
    if (!args.some((arg) => arg.toLowerCase() === "-recorder")) args.push("-recorder");
    args.push(engineFlag, mainFile);
    const environment = profileEnvironment(profile.executable);
    // Root-relative project resources retain priority; nested documents may
    // also import sibling resources/aux files. The empty tail keeps TeX defaults.
    const sourceDirectory = dirname(resolve(root, mainFile));
    environment.TEXINPUTS = [root, sourceDirectory, environment.TEXINPUTS ?? ""].join(delimiter) + delimiter;
    environment.BIBINPUTS = [root, sourceDirectory, environment.BIBINPUTS ?? ""].join(delimiter) + delimiter;
    signal.throwIfAborted();
    const child = spawn(profile.executable, args, {
      cwd: root,
      shell: false,
      windowsHide: true,
      env: environment
    });
    const logStream = createWriteStream(logPath, { encoding: "utf8", flags: "w" });
    let logError: Error | undefined;
    const resumeOutput = () => { child.stdout.resume(); child.stderr.resume(); };
    logStream.on("drain", resumeOutput);
    const logFinished = new Promise<void>((done) => {
      logStream.once("finish", done);
      logStream.once("error", (error) => { logError = error; resumeOutput(); done(); });
    });
    const writeLog = (chunk: Buffer) => {
      if (logError || logStream.destroyed || logStream.writableEnded) return;
      // stdout and stderr share one file. Bound its pending writes when TeX
      // produces output faster than storage can accept it.
      if (!logStream.write(chunk)) { child.stdout.pause(); child.stderr.pause(); }
    };
    const active: ActiveCompilation = { child };
    this.#active.set(compilationId, active);
    let stdoutTail = "";
    let stderrTail = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutTail = appendTail(stdoutTail, chunk);
      writeLog(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = appendTail(stderrTail, chunk);
      writeLog(chunk);
    });

    const timeoutMs = Math.min(Math.max(input.timeoutMs ?? profile.timeoutMs, 1_000), maximumTimeoutMs);
    const timer = setTimeout(() => {
      active.requestedState = "timedOut";
      void terminateProcessTree(child);
    }, timeoutMs);

    let exitCode: number | null;
    try {
      exitCode = await new Promise<number | null>((done, reject) => {
        let processError: NodeJS.ErrnoException | undefined;
        child.once("error", (error: NodeJS.ErrnoException) => { processError = error; });
        // exit may precede the last stdout/stderr data, especially for latexmk's
        // child tools. close confirms that both output pipes have drained.
        child.once("close", (code) => {
          if (processError?.code === "ENOENT") reject(new AppError("TOOLCHAIN_NOT_FOUND", `Compiler executable not found: ${profile.executable}`, { cause: processError }));
          else if (processError) reject(processError);
          else done(code);
        });
      });
    } finally {
      clearTimeout(timer);
      this.#active.delete(compilationId);
      if (!logStream.destroyed && !logStream.writableEnded) logStream.end();
      await logFinished;
    }
    if (logError) throw new AppError("COMPILATION_FAILED", `Could not write compilation log: ${logError.message}`, { cause: logError, details: { logPath } });

    const finished = this.#clock.now();
    const pdfPath = expectedPdf;
    let pdfExists = true;
    try { await access(pdfPath); } catch { pdfExists = false; }
    const status = active.requestedState ?? (exitCode === 0 && pdfExists ? "succeeded" : "failed");
    const pdfArtifactPath = status === "succeeded" ? resolve(buildLogDirectory, `${compilationId}.pdf`) : undefined;
    if (pdfArtifactPath) {
      await copyFile(pdfPath, pdfArtifactPath);
      // Windows copyFile preserves the source PDF's mtime, including when
      // latexmk reuses an unchanged PDF. Cache age belongs to this build.
      const captured = new Date();
      await utimes(pdfArtifactPath, captured, captured);
    }
    const processLog = await readDiagnosticLog(logPath);
    const processDiagnostics = parseLatexDiagnostics(processLog.content, root, mainFile);
    const sourcePath = resolve(root, mainFile);
    const jobName = basename(sourcePath, extname(sourcePath));
    const componentLogs = await Promise.all([".log", ".blg"].map(async (extension) => {
      for (const directory of outputDirectory !== root ? [outputDirectory] : [...new Set([root, dirname(sourcePath)])]) {
        try { return await readDiagnosticLog(resolve(directory, `${jobName}${extension}`)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      return { content: "", truncated: false };
    }));
    const hasFinalToolLogs = componentLogs.some(log => Boolean(log.content));
    const recorderInputs = await readRecorderInputs(root, mainFile, args, outputDirectory !== root);
    const finalDiagnostics = hasFinalToolLogs ? parseLatexDiagnostics(componentLogs.map(log => log.content).join("\n"), root, mainFile) : processDiagnostics;
    const toolDiagnostics = hasFinalToolLogs ? processDiagnostics.filter((item) => ["latexmk", "bibtex", "biber", "system", "filesystem", "external"].includes(item.source)) : [];
    const diagnostics = [...new Map([...finalDiagnostics, ...toolDiagnostics].map((item) => [`${item.severity}|${item.source}|${item.code ?? ""}|${item.message}|${item.file ?? ""}|${item.line ?? ""}`, item])).values()];
    if (processLog.truncated || componentLogs.some(log => log.truncated)) diagnostics.push({ severity: "warning", source: "system", category: "build", code: "COMPILATION_LOG_TRUNCATED", message: "Diagnostic parsing used the beginning and end of a log larger than 8 MB. The complete log remains on disk." });
    if (status === "failed" && diagnostics.every((item) => item.severity !== "error" && item.severity !== "fatal")) {
      diagnostics.push({
        severity: "error", source: "latexmk", category: "build", code: "COMPILATION_FAILED",
        message: pdfExists ? `latexmk exited with code ${exitCode ?? "unknown"}` : "Compilation did not produce the expected PDF"
      });
    }
    if (status === "timedOut") diagnostics.push({ severity: "fatal", source: "system", category: "build", code: "COMPILATION_TIMEOUT", message: `Compilation exceeded ${timeoutMs} ms` });
    if (status === "cancelled") diagnostics.push({ severity: "info", source: "system", category: "build", code: "COMPILATION_CANCELLED", message: "Compilation was cancelled" });

    // Keep the latest log and successful immutable PDF per TeX target. A later
    // failed build or an AI log must not evict the last successful project PDF.
    const normalizedRoot = resolve(root);
    const targetKey = `${normalizedRoot}\0${mainFile}`;
    const previous = this.#latestArtifacts.get(targetKey);
    this.#latestArtifacts.set(targetKey, { root: normalizedRoot, logId: compilationId,
      ...(pdfArtifactPath ? { pdfId: compilationId } : previous?.pdfId ? { pdfId: previous.pdfId } : {}) });
    if (previous && previous.logId !== compilationId) {
      try { await rm(resolve(buildLogDirectory, `${previous.logId}.log`), { force: true }); }
      catch { /* A stale log is harmless; cleanup must not fail a completed build. */ }
    }
    await this.pruneBuildArtifacts(normalizedRoot);

    return {
      compilationId,
      status,
      exitCode,
      startedAt: started.toISOString(),
      finishedAt: finished.toISOString(),
      durationMs: Math.max(0, finished.getTime() - started.getTime()),
      mainFile,
      ...(pdfExists ? { pdfPath } : {}),
      ...(pdfArtifactPath ? { pdfArtifactPath } : {}),
      logPath,
      diagnostics,
      ...(recorderInputs.length ? { recorderInputs } : {}),
      stdoutTail,
      stderrTail
    };
  }

  async cancel(compilationId: string): Promise<{ cancelled: boolean }> {
    const repair = this.#repairControllers.get(compilationId); repair?.abort();
    const active = this.#active.get(compilationId);
    if (active === undefined) return { cancelled: repair !== undefined };
    active.requestedState = "cancelled";
    await terminateProcessTree(active.child);
    return { cancelled: true };
  }
}
