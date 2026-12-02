import { t } from "../i18n/index.js";
import { useSyncExternalStore } from "react";
import { preferenceDefaults, type PreferenceKey, type PreferenceValues, type SettingsSnapshot } from "@latex-editor/contracts";
import { setLocale } from "../i18n/index.js";

let snapshot: SettingsSnapshot = { global: {}, project: {} };
let projectId: string | undefined;
let revision = 0;
let loadSequence = 0;
let error = "";
const listeners = new Set<() => void>();
if (typeof window !== "undefined") window.latexEditor?.settings.onUpdate?.(update => {
  snapshot = { ...snapshot, global: update.snapshot.global, ...(update.snapshot.toolchain ? { toolchain: update.snapshot.toolchain } : {}), ...(update.projectId === projectId && update.projectId ? { project: update.snapshot.project } : {}) };
  publish();
});
function publish() {
  setLocale(snapshot.global.locale ?? "en");
  document.documentElement.dataset.theme = snapshot.global.theme ?? "light";
  document.documentElement.lang = snapshot.global.locale ?? "en";
  revision += 1; listeners.forEach((listener) => listener());
}
export const settings = {
  get<K extends PreferenceKey>(key: K): PreferenceValues[K] { return (snapshot.project[key] ?? snapshot.global[key] ?? preferenceDefaults[key]) as PreferenceValues[K]; },
  global<K extends PreferenceKey>(key: K): PreferenceValues[K] { return (snapshot.global[key] ?? preferenceDefaults[key]) as PreferenceValues[K]; },
  snapshot: () => snapshot,
  error: () => error,
  projectId: () => projectId,
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  async load(id?: string) {
    const sequence = ++loadSequence;
    const next = await window.latexEditor!.settings.get(id);
    if (sequence !== loadSequence) return;
    projectId = id; snapshot = next; publish();
  },
  async set<K extends PreferenceKey>(key: K, value: PreferenceValues[K] | undefined, scope: "global" | "project" = "global") {
    await settings.setStrict(key, value, scope).catch(() => undefined);
  },
  /** Automation callers need a rejected promise when a setting could not be saved. */
  async setStrict<K extends PreferenceKey>(key: K, value: PreferenceValues[K] | undefined, scope: "global" | "project" = "global") {
    try {
      const id = scope === "project" ? projectId : undefined;
      if (scope === "project" && !id) throw new Error(t("ui.service.no_active_project"));
      const next = await window.latexEditor!.settings.set(key, value, id);
      if (!id) snapshot = { ...snapshot, global: next.global, ...(next.toolchain ? { toolchain: next.toolchain } : {}) };
      else if (projectId === id) snapshot = next;
      error = ""; publish();
    } catch (reason) { error = reason instanceof Error ? reason.message : String(reason); publish(); throw reason; }
  },
  reset(key: PreferenceKey, scope: "global" | "project" = "global") { return settings.set(key, undefined, scope); },
  async applyPreset(id: string, scope: "global" | "project" = "global") {
    const requestedProject = projectId;
    const requestedLoad = loadSequence;
    try {
      const target = scope === "project" ? projectId : undefined;
      if (scope === "project" && !target) throw new Error(t("ui.service.no_active_project"));
      const next = await window.latexEditor!.settings.applyPreset(id, target);
      if (!target) snapshot = { ...snapshot, global: next.global, ...(next.toolchain ? { toolchain: next.toolchain } : {}) };
      else if (projectId === target) snapshot = next;
      error = ""; publish();
      window.dispatchEvent(new Event("texweave-themes-changed"));
    } catch (reason) {
      // Recovery for an old request must not supersede a project/home load.
      if (requestedLoad === loadSequence && requestedProject === projectId) await settings.load(requestedProject);
      error = reason instanceof Error ? reason.message : String(reason); publish();
      throw reason;
    }
  },
  async detect(manual?: "directory" | "executable") {
    try {
      const toolchain = await window.latexEditor!.settings.detectToolchain(manual);
      if (toolchain) snapshot = { ...snapshot, toolchain };
      error = "";
    } catch (reason) { error = String(reason); }
    publish();
  }
};
export function useSettings() {
  useSyncExternalStore(settings.subscribe, () => revision);
  return settings;
}
