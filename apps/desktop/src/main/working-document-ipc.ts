import { desktopInvoke } from "@latex-editor/contracts/desktop-ipc";
import type { ProjectWorkingDocumentService } from "@latex-editor/application" with { "resolution-mode": "import" };
import { handleIpc } from "./ipc.js";

/** A working document session belongs to its renderer, including cleanup on crash. */
export function registerWorkingDocumentIpc(getService: () => ProjectWorkingDocumentService): void {
  type Owner = { senderId: number; sessionId: string; closing?: Promise<void>; dispose(): void };
  const owners = new Map<string, Owner>();
  const release = (projectId: string, owner: Owner): Promise<void> => {
    if (owner.closing) return owner.closing;
    owner.dispose();
    owner.closing = Promise.resolve().then(() => getService().close(projectId, owner.sessionId)).finally(() => {
      if (owners.get(projectId) === owner) owners.delete(projectId);
    });
    return owner.closing;
  };
  handleIpc(desktopInvoke.documents.sync, async (event, projectId, input) => {
    let owner = owners.get(projectId);
    if (owner?.closing) { await owner.closing; owner = owners.get(projectId); }
    if (owner && (owner.senderId !== event.sender.id || owner.sessionId !== input.sessionId)) throw new Error("This project is being edited in another document session.");
    if (!owner) {
      const ownership: Owner = { senderId: event.sender.id, sessionId: input.sessionId, dispose: () => {
        event.sender.removeListener("destroyed", invalidated);
        event.sender.removeListener("render-process-gone", invalidated);
        event.sender.removeListener("did-navigate", invalidated);
      } };
      const invalidated = () => {
        if (owners.get(projectId) !== ownership) return;
        void release(projectId, ownership).catch(error => console.warn("Unable to release editor documents", error));
      };
      owners.set(projectId, ownership);
      event.sender.once("destroyed", invalidated);
      event.sender.once("render-process-gone", invalidated);
      // Electron emits this only for committed main-frame navigation, including
      // reload. In-page/hash changes retain the current editor session.
      event.sender.on("did-navigate", invalidated);
    }
    return getService().sync(projectId, input);
  });
  handleIpc(desktopInvoke.documents.close, async (event, projectId, sessionId) => {
    const owner = owners.get(projectId);
    if (!owner || owner.senderId !== event.sender.id || owner.sessionId !== sessionId) return;
    // Keep ownership until the serialized close is finished.
    await release(projectId, owner);
  });
}
