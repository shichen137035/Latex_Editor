// Project annotations exercise real metadata IPC and editor actions, with no model requests.
const { app, BrowserWindow, ipcMain } = require("electron");
const { desktopInvoke } = require("@latex-editor/contracts/desktop-ipc");
const { mkdtempSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const assert = require("node:assert/strict");
const root = mkdtempSync(join(tmpdir(), "texweave-annotations-"));
const projects = join(root, "projects");
mkdirSync(projects);
app.setPath("userData", join(root, "profile"));
const delay = ms => new Promise(done => setTimeout(done, ms));
const errors = [];
let page;
let modelRequests = 0;
const documentSyncs = [];
const registerHandler = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, handler) => registerHandler(channel, channel === desktopInvoke.documents.sync.channel ? async (event, projectId, input) => {
  const attempt = { projectId, sessionId: input.sessionId, complete: false };
  documentSyncs.push(attempt);
  const result = await handler(event, projectId, input);
  attempt.complete = true;
  return result;
} : handler);
const evaluate = script => page.webContents.executeJavaScript(script, true);
app.on("web-contents-created", (_event, contents) => {
  contents.on("console-message", ({ level, message }) => {
    if ((level === "error" || level === 3) && !message.includes("Canceled: Canceled")) errors.push(message);
  });
  contents.on("render-process-gone", (_event, detail) => errors.push(JSON.stringify(detail)));
});
async function until(script, label) {
  for (let attempt = 0; attempt < 200; attempt++) {
    assert.deepEqual(errors, []);
    if (typeof script === "function" ? await script() : await evaluate(script)) return;
    await delay(50);
  }
  console.error(await evaluate('({text:document.body.innerText.slice(-2200),active:document.activeElement?.outerHTML.slice(0,300)})'));
  writeFileSync(join(root, "annotation-timeout.png"), (await page.webContents.capturePage()).toPNG());
  throw new Error(`Timed out: ${label}`);
}
async function captureEditor() {
  await until('!!document.querySelector(".editor-surface .monaco-editor textarea")', "source editor mounted");
  await evaluate(`(() => {
    const surface = document.querySelector('.editor-surface');
    let fiber = surface[Object.keys(surface).find(key => key.startsWith('__reactFiber$'))];
    for (; fiber; fiber = fiber.return) for (let hook = fiber.memoizedState; hook; hook = hook.next) {
      const value = hook.memoizedState?.current;
      if (value && typeof value.getModel === 'function' && typeof value.getAction === 'function') { window.annotationTestEditor = value; return; }
    }
    throw new Error('Source editor not found');
  })()`);
  await until('window.annotationTestEditor.getLayoutInfo().contentWidth > 0', "source editor layout ready");
}
async function fillDialog(text, kind) {
  await until('!!document.querySelector(".annotation-dialog textarea")', "annotation dialog");
  if (kind) await evaluate(`(() => { const select = document.querySelector('.annotation-dialog select'); select.value = ${JSON.stringify(kind)}; select.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await evaluate('document.querySelector(".annotation-dialog textarea").focus(); document.querySelector(".annotation-dialog textarea").select()');
  await page.webContents.insertText(text);
  await evaluate('document.querySelector(".annotation-dialog button[type=submit]").click()');
  await until('!document.querySelector(".annotation-dialog")', "annotation saved");
}
async function openAnnotations() {
  await evaluate('document.querySelector(".activity-bar button[title^=Annotations]").click()');
  await until('!!document.querySelector(".annotation-panel")', "annotations sidebar");
}
const mainSource = "\\documentclass{article}\n\\begin{document}\n\\section{Notes}\nSOURCE_TARGET sentence.\n\\end{document}\n";
const otherSource = "\\section{Secondary}\n\\begin{remark}\nVISUAL_TARGET paragraph.\n\\end{remark}\n";
async function run() {
  while (!BrowserWindow.getAllWindows().length) await delay(50);
  page = BrowserWindow.getAllWindows()[0];
  await until('!!window.latexEditor && !!document.querySelector(".project-directory-v044")', "project directory");
  const project = await evaluate(`window.latexEditor.projects.create({name:"Annotation regression",parentPath:${JSON.stringify(projects)}})`);
  const id = JSON.stringify(project.id);
  await evaluate('window.latexEditor.settings.set("locale","en")');
  await evaluate(`window.latexEditor.settings.set("autoSave","off",${id})`);
  await evaluate(`window.latexEditor.settings.set("layout",{mode:"single",singlePane:"source",leftPane:"source",rightPane:"pdf"},${id})`);
  await evaluate(`window.latexEditor.files.write(${id},"main.tex",${JSON.stringify(mainSource)})`);
  await evaluate(`window.latexEditor.files.write(${id},"other.tex",${JSON.stringify(otherSource)})`);
  page.reload();
  await until('!!document.querySelector(".directory-project-row")', "project registered");
  await evaluate('document.querySelector(".directory-project-row").click()');
  await until('document.querySelector(".editor-surface .view-lines")?.textContent.includes("SOURCE_TARGET")', "source loaded");
  page.focus();
  await captureEditor();
  await evaluate(`(() => {
    const editor = window.annotationTestEditor, model = editor.getModel();
    const start = model.getValue().indexOf('SOURCE_TARGET sentence.'), end = start + 'SOURCE_TARGET sentence.'.length;
    const a = model.getPositionAt(start), b = model.getPositionAt(end);
    editor.setSelection({startLineNumber:a.lineNumber,startColumn:a.column,endLineNumber:b.lineNumber,endColumn:b.column});
    editor.focus(); return editor.getAction('texweave.addAnnotation').run();
  })()`);
  await until('document.querySelector(".annotation-dialog blockquote")?.textContent === "SOURCE_TARGET sentence."', "source range captured");
  assert.equal(await evaluate('document.querySelector(".annotation-dialog select").value'), "suggestion");
  await fillDialog("SUGGESTION_BODY rewrite this sentence clearly.");
  await until('document.querySelectorAll(".annotation-card").length === 1', "first suggestion card");
  let saved = await evaluate(`window.latexEditor.annotations.list(${id})`);
  const suggestion = saved[0];
  assert.equal(suggestion.kind, "suggestion");
  assert.equal(suggestion.anchor.quote, "SOURCE_TARGET sentence.");
  assert.equal(suggestion.path, "main.tex");
  assert.equal((await evaluate(`window.latexEditor.files.read(${id},"main.tex")`)).content, mainSource);
  console.log("PASS actual Monaco annotation action captures selected source and saves a suggestion without changing LaTeX");

  await evaluate('document.querySelector(".activity-bar button[title^=Files]").click()');
  await evaluate(`document.querySelector('.tree-row[data-path="other.tex"]').click()`);
  await until('document.querySelector(".editor-tabs button.active")?.textContent.includes("other.tex")', "secondary file opened");
  await evaluate('Array.from(document.querySelectorAll(".view-switch button")).find(button => button.textContent === "Visual").click()');
  await until('!!document.querySelector(".preview-block[data-environment=remark] > .preview-block-header")', "Visual block ready");
  await evaluate('document.querySelector(".preview-block[data-environment=remark] > .preview-block-header .preview-block-header-main").click()');
  await until('!!document.querySelector(".preview-block[data-environment=remark] > .preview-block-header .preview-block-delete")', "Visual block selected");
  await evaluate('document.querySelector(".preview-block[data-environment=remark]").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:500,clientY:260}))');
  await until('Array.from(document.querySelectorAll(".preview-selection-toolbar button")).some(button => button.textContent === "Add annotation")', "Visual block annotation toolbar");
  await evaluate('Array.from(document.querySelectorAll(".preview-selection-toolbar button")).find(button => button.textContent === "Add annotation").click()');
  await until('document.querySelector(".annotation-dialog blockquote")?.textContent.includes("VISUAL_TARGET")', "Visual block range captured");
  await fillDialog("NOTE_BODY keep this context.", "note");
  await until('document.querySelectorAll(".annotation-card").length === 2', "project-wide annotation list");
  saved = await evaluate(`window.latexEditor.annotations.list(${id})`);
  const note = saved.find(item => item.kind === "note");
  assert.equal(note.path, "other.tex");
  assert.ok(note.anchor.quote.includes("\\begin{remark}"));
  assert.equal((await evaluate(`window.latexEditor.files.read(${id},"other.tex")`)).content, otherSource);
  assert.equal(JSON.parse(readFileSync(join(project.canonicalPath, ".texweave", "annotations.json"), "utf8")).annotations.length, 2);
  await until(() => documentSyncs.some(sync => sync.projectId === project.id && sync.complete), "initial working document session synchronized");
  const originalSession = documentSyncs.filter(sync => sync.projectId === project.id && sync.complete).at(-1).sessionId;
  page.reload();
  await until('!!document.querySelector(".directory-project-row")', "reload project list");
  await evaluate('document.querySelector(".directory-project-row").click()');
  await until('!!document.querySelector(".workbench")', "reopened project");
  await until(() => documentSyncs.some(sync => sync.projectId === project.id && sync.sessionId !== originalSession && sync.complete), "replacement document session synchronized after reload");
  await openAnnotations();
  await until('document.querySelectorAll(".annotation-card").length === 2', "annotations restored from metadata");
  console.log("PASS Visual block annotations, cross-file project listing and reload persistence");

  await evaluate('Array.from(document.querySelectorAll(".annotation-card.note footer button")).find(button => button.textContent === "Edit").click()');
  await fillDialog("UPDATED_NOTE keep this context.");
  assert.equal((await evaluate(`window.latexEditor.annotations.list(${id})`)).find(item => item.id === note.id).text, "UPDATED_NOTE keep this context.");
  // Reopen both files after reload so the normal external-file watcher owns them.
  await evaluate('document.querySelector(".activity-bar button[title^=Files]").click()');
  await evaluate(`document.querySelector('.tree-row[data-path="main.tex"]').click()`);
  await until('document.querySelector(".editor-tabs button.active")?.textContent.includes("main.tex")', "main file watched");
  await evaluate(`document.querySelector('.tree-row[data-path="other.tex"]').click()`);
  await until('document.querySelector(".editor-tabs button.active")?.textContent.includes("other.tex")', "secondary file restored before cross-file jump");
  await openAnnotations();
  const movedSource = "% External insertion\n" + mainSource;
  writeFileSync(join(project.canonicalPath, "main.tex"), movedSource);
  await until(`document.querySelector('.annotation-card.suggestion .annotation-location')?.textContent.includes('Line ${suggestion.anchor.line + 1}')`, "anchor relocated after external edit");
  await evaluate('document.querySelector(".annotation-card.suggestion .annotation-excerpt").click()');
  await until('document.querySelector(".editor-tabs button.active")?.textContent.includes("main.tex")', "annotation jump across files");
  await evaluate('Array.from(document.querySelectorAll(".view-switch button")).find(button => button.textContent === "Code").click()');
  await captureEditor();
  await until(`window.annotationTestEditor.getPosition()?.lineNumber === ${suggestion.anchor.line + 1}`, "jump lands on relocated source line");
  writeFileSync(join(project.canonicalPath, "main.tex"), movedSource.replace("SOURCE_TARGET sentence.", "REPLACED_PASSAGE."));
  await until('!!document.querySelector(".annotation-card.suggestion .annotation-stale")', "changed quote shows stale hint");
  console.log("PASS note editing, external-source relocation, cross-file jumping and stale-anchor feedback");

  for (const endpoint of [desktopInvoke.ai.status, desktopInvoke.ai.detect, desktopInvoke.ai.copilotStatus]) {
    ipcMain.removeHandler(endpoint.channel);
    ipcMain.handle(endpoint.channel, () => ({ auth: "signed_in", process: "running", accountLabel: "Annotation regression" }));
  }
  for (const endpoint of [desktopInvoke.ai.models, desktopInvoke.ai.copilotModels]) {
    ipcMain.removeHandler(endpoint.channel); ipcMain.handle(endpoint.channel, () => []);
  }
  ipcMain.removeHandler(desktopInvoke.ai.send.channel);
  ipcMain.handle(desktopInvoke.ai.send.channel, () => { modelRequests++; throw new Error("Unexpected model request"); });
  await evaluate('document.querySelector(".annotation-card.suggestion .annotation-ask").click()');
  await until(`document.querySelector('.ai-composer textarea')?.value.includes(${JSON.stringify(suggestion.id)})`, "suggestion AI draft");
  let draft = await evaluate('document.querySelector(".ai-composer textarea").value');
  assert.ok(!draft.includes(suggestion.anchor.quote) && !draft.includes("SUGGESTION_BODY"));
  await openAnnotations();
  await evaluate('document.querySelector(".annotation-card.note .annotation-ask").click()');
  await until(`document.querySelector('.ai-composer textarea')?.value.includes(${JSON.stringify(note.id)})`, "note AI draft");
  draft = await evaluate('document.querySelector(".ai-composer textarea").value');
  assert.ok(draft.includes(suggestion.id));
  assert.ok(!draft.includes("UPDATED_NOTE") && !draft.includes("VISUAL_TARGET") && draft.length < 1000);
  assert.equal(modelRequests, 0);
  assert.equal((await evaluate(`window.latexEditor.annotations.list(${id})`)).length, 2);
  console.log("PASS Ask AI seeds compact annotation-id drafts for notes and suggestions, without sending or removing either item");

  await openAnnotations();
  await evaluate('window.annotationConfirmations=[]; window.confirm=message=>{window.annotationConfirmations.push(message);return false}; void 0');
  await evaluate('document.querySelector(".annotation-complete").click()');
  await delay(100);
  assert.equal((await evaluate(`window.latexEditor.annotations.list(${id})`)).length, 2);
  assert.equal(await evaluate('window.annotationConfirmations.length'), 1);
  await evaluate('window.confirm=message=>{window.annotationConfirmations.push(message);return true}; void 0');
  await evaluate('document.querySelector(".annotation-complete").click()');
  await until('document.querySelectorAll(".annotation-card").length === 1 && !!document.querySelector(".annotation-card.note")', "confirmed suggestion completion");
  const remaining = await evaluate(`window.latexEditor.annotations.list(${id})`);
  assert.deepEqual(remaining.map(item => item.id), [note.id]);
  await evaluate('window.confirm=message=>{window.annotationConfirmations.push(message);return false}; document.querySelector(".annotation-delete").click()');
  await delay(100);
  assert.deepEqual((await evaluate(`window.latexEditor.annotations.list(${id})`)).map(item => item.id), [note.id]);
  assert.equal(await evaluate('window.annotationConfirmations.length'), 3);
  assert.equal(modelRequests, 0);
  console.log("PASS cancel preserves suggestions, confirmed completion removes only the suggestion, and ordinary note deletion also requests confirmation");

  await evaluate('document.querySelector(".activity-bar button[title^=Files]").click()');
  await until(`!!document.querySelector('.tree-row[data-path="other.tex"]')`, "annotated file in the tree");
  await evaluate(`document.querySelector('.tree-row[data-path="other.tex"]').dispatchEvent(new MouseEvent("contextmenu", {bubbles:true,clientX:130,clientY:160}))`);
  await until('Array.from(document.querySelectorAll(".context-menu button")).some(button => button.textContent === "Rename")', "annotated file menu");
  await evaluate('Array.from(document.querySelectorAll(".context-menu button")).find(button => button.textContent === "Rename").click()');
  await until('!!document.querySelector(".entry-name-form input")', "rename input");
  await evaluate('const renameInput = document.querySelector(".entry-name-form input"); renameInput.focus(); renameInput.select()');
  await page.webContents.insertText("renamed.tex");
  await evaluate('document.querySelector(".entry-name-form button[type=submit]").click()');
  await until(`!!document.querySelector('.tree-row[data-path="renamed.tex"]')`, "annotated file renamed");
  await openAnnotations();
  await until('document.querySelector(".annotation-card.note .annotation-location")?.textContent.includes("renamed.tex")', "annotation tracks rename without manual refresh");
  const renamedNote = (await evaluate(`window.latexEditor.annotations.list(${id})`))[0];
  assert.equal(renamedNote.id, note.id);
  assert.deepEqual(renamedNote.anchor, note.anchor);
  await evaluate('document.querySelector(".annotation-card.note .annotation-excerpt").click()');
  await until('document.querySelector(".editor-tabs button.active")?.textContent.includes("renamed.tex")', "annotation jumps to renamed file");
  assert.deepEqual(errors, []);
  console.log("PASS annotation retains its identity and navigates after a file rename");
}
require("../../dist/main/index.js");
const timeout = setTimeout(() => { console.error("Annotation check timed out"); console.error("Artifacts:", root); app.exit(1); }, 90000);
app.whenReady().then(run).then(() => { clearTimeout(timeout); console.log("Artifacts:", root); app.exit(0); }).catch(error => { console.error(error); console.error("Artifacts:", root); app.exit(1); });
