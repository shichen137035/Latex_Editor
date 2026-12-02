import { describe, expect, it } from "vitest";
import type { AIConversation } from "@latex-editor/contracts";
import { mergeConversation } from "../../apps/desktop/src/renderer/ai/conversationState.js";

function conversation(): AIConversation {
  return {
    id: "chat", mode: "codex", title: "Settings", createdAt: 1, updatedAt: 1, revision: 1,
    messages: [{ id: "answer", role: "assistant", content: "Changed.", createdAt: 1, status: "complete", operations: [{
      operationId: "theme", capabilityId: "settings.theme.set", title: "Change theme", scope: "global", status: "verified",
      before: { theme: "light", colors: ["blue", { label: "green" }] }, after: { theme: "dark", colors: ["cyan"] }
    }] }, { id: "active", role: "assistant", content: "Working", createdAt: 2, status: "streaming" }]
  };
}

describe("AI conversation rendering identity", () => {
  it("reuses completed operation messages across cloned token snapshots", () => {
    const current = conversation(), incoming = structuredClone(current);
    incoming.revision = 2;
    incoming.messages[1]!.content += ".";
    const merged = mergeConversation(current, incoming);
    expect(merged.messages[0]).toBe(current.messages[0]);
    expect(merged.messages[1]).toBe(incoming.messages[1]);
  });

  it("keeps active reply reports stable while text streams", () => {
    const current = conversation();
    current.messages[0]!.status = "streaming";
    const incoming = structuredClone(current);
    incoming.revision = 2;
    incoming.messages[0]!.content += " Still checking.";
    const merged = mergeConversation(current, incoming);
    expect(merged.messages[0]!.content).toBe(incoming.messages[0]!.content);
    expect(merged.messages[0]!.operations).toBe(current.messages[0]!.operations);
  });

  it("publishes changed nested report values and undo statuses", () => {
    const current = conversation(), incoming = structuredClone(current);
    incoming.revision = 2;
    incoming.messages[0]!.operations![0]!.before = { theme: "light", colors: ["blue", { label: "purple" }] };
    expect(mergeConversation(current, incoming).messages[0]).toBe(incoming.messages[0]);
    const reverted = structuredClone(current);
    reverted.revision = 3;
    reverted.messages[0]!.operations![0]!.status = "reverted";
    expect(mergeConversation(current, reverted).messages[0]!.operations![0]!.status).toBe("reverted");
  });
});
