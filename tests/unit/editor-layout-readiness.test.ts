import { describe, expect, it, vi } from "vitest";
import { prepareSourceEditorLayout } from "../../apps/desktop/src/renderer/workbench/editorStateEffects.js";

function editorFixture(width: number, height: number) {
  const host = { clientWidth: width, clientHeight: height };
  let layout = { width: 5, height: 5, contentWidth: -70 };
  const editor = {
    getContainerDomNode: () => host,
    getLayoutInfo: () => layout,
    layout: vi.fn((dimension: { width: number; height: number }) => { layout = { ...dimension, contentWidth: dimension.width - 80 }; })
  };
  return { host, editor, ready: () => prepareSourceEditorLayout(editor as unknown as Parameters<typeof prepareSourceEditorLayout>[0]) };
}

describe("Source editor layout before position restoration", () => {
  it("measures the visible host before revealing a wrapped line", () => {
    const f = editorFixture(1374, 852);
    expect(f.ready()).toBe(true);
    expect(f.editor.layout).toHaveBeenCalledExactlyOnceWith({ width: 1374, height: 852 });
    expect(f.ready()).toBe(true);
    expect(f.editor.layout).toHaveBeenCalledOnce();
  });

  it("keeps navigation pending while the host is hidden or has no usable text area", () => {
    const f = editorFixture(0, 0);
    expect(f.ready()).toBe(false);
    expect(f.editor.layout).not.toHaveBeenCalled();
    f.host.clientWidth = 5; f.host.clientHeight = 5;
    expect(f.ready()).toBe(false);
    f.host.clientWidth = 1374; f.host.clientHeight = 852;
    expect(f.ready()).toBe(true);
  });
});
