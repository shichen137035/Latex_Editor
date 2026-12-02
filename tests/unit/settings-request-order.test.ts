import { afterEach, describe, expect, it, vi } from "vitest";
import type { SettingsSnapshot } from "@latex-editor/contracts";
import { settings } from "../../apps/desktop/src/renderer/settings/service.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

afterEach(() => vi.unstubAllGlobals());

describe("Renderer settings request ordering", () => {
  it("ignores an older project load completed after the latest project or home load", async () => {
    const pending = new Map<string, ReturnType<typeof deferred<SettingsSnapshot>>>();
    const get = vi.fn((id?: string) => {
      const request = deferred<SettingsSnapshot>(); pending.set(id ?? "home", request); return request.promise;
    });
    const set = vi.fn(async () => ({ global: {}, project: {} }));
    vi.stubGlobal("document", { documentElement: { dataset: {}, lang: "en" } });
    vi.stubGlobal("window", { latexEditor: { settings: { get, set } } });
    const first = settings.load("old"), latest = settings.load("current");
    pending.get("current")!.resolve({ global: {}, project: { fontSize: 19 } }); await latest;
    pending.get("old")!.resolve({ global: {}, project: { fontSize: 14 } }); await first;
    expect(settings.projectId()).toBe("current"); expect(settings.get("fontSize")).toBe(19);
    await settings.setStrict("fontSize", 20, "project");
    expect(set).toHaveBeenCalledWith("fontSize", 20, "current");
    const previous = settings.load("previous"), home = settings.load();
    pending.get("home")!.resolve({ global: {}, project: {} }); await home;
    pending.get("previous")!.resolve({ global: {}, project: { fontSize: 25 } }); await previous;
    expect(settings.projectId()).toBeUndefined();
  });

  it("keeps a preset response scoped to the project where it was requested", async () => {
    const applying = deferred<SettingsSnapshot>();
    const applyPreset = vi.fn(() => applying.promise);
    vi.stubGlobal("document", { documentElement: { dataset: {}, lang: "en" } });
    vi.stubGlobal("window", { dispatchEvent: vi.fn(), latexEditor: { settings: {
      get: async (id?: string) => ({ global: {}, project: id === "first" ? { fontSize: 16 } : { fontSize: 21 } }), applyPreset
    } } });
    await settings.load("first");
    const saving = settings.applyPreset("preset", "project");
    await settings.load("second");
    applying.resolve({ global: {}, project: { fontSize: 17 } }); await saving;
    expect(applyPreset).toHaveBeenCalledWith("preset", "first");
    expect(settings.projectId()).toBe("second"); expect(settings.get("fontSize")).toBe(21);
    await settings.load();
  });

  it.each(["second", undefined])("keeps a pending %s load current when an earlier project's preset fails", async destination => {
    const applying = deferred<SettingsSnapshot>(), loading = deferred<SettingsSnapshot>();
    const get = vi.fn((id?: string) => id === "first" ? Promise.resolve({ global: {}, project: { fontSize: 16 } }) : loading.promise);
    const set = vi.fn(async () => ({ global: {}, project: {} }));
    vi.stubGlobal("document", { documentElement: { dataset: {}, lang: "en" } });
    vi.stubGlobal("window", { dispatchEvent: vi.fn(), latexEditor: { settings: { get, set, applyPreset: () => applying.promise } } });
    await settings.load("first");
    const saving = settings.applyPreset("preset", "project");
    const rejected = expect(saving).rejects.toThrow("Preset failed");
    const navigation = settings.load(destination);
    applying.reject(new Error("Preset failed")); await rejected;
    loading.resolve({ global: { fontSize: 19 }, project: destination ? { fontSize: 21 } : {} }); await navigation;
    expect(get).toHaveBeenCalledTimes(2);
    expect(settings.projectId()).toBe(destination);
    expect(settings.get("fontSize")).toBe(destination ? 21 : 19);
    if (destination) {
      await settings.setStrict("fontSize", 22, "project");
      expect(set).toHaveBeenCalledWith("fontSize", 22, destination);
    }
  });

  it("still refreshes a failed preset when its project remains current", async () => {
    const get = vi.fn().mockResolvedValueOnce({ global: {}, project: { fontSize: 16 } }).mockResolvedValue({ global: {}, project: { fontSize: 18 } });
    vi.stubGlobal("document", { documentElement: { dataset: {}, lang: "en" } });
    vi.stubGlobal("window", { latexEditor: { settings: { get, applyPreset: async () => { throw new Error("Preset failed"); } } } });
    await settings.load("first");
    await expect(settings.applyPreset("preset", "project")).rejects.toThrow("Preset failed");
    expect(get).toHaveBeenCalledTimes(2);
    expect(settings.projectId()).toBe("first"); expect(settings.get("fontSize")).toBe(18);
  });
});
