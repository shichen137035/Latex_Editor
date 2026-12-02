import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectAnnotation } from "@latex-editor/contracts";
import { t } from "../i18n/index.js";

type AnnotationInput = Pick<ProjectAnnotation, "path" | "kind" | "text" | "anchor">;
type State = { projectId: string; annotations: ProjectAnnotation[]; loading: boolean; busy: boolean; error: string };
const emptyAnnotations: ProjectAnnotation[] = [];

export function useProjectAnnotations(projectId: string) {
  const api = window.latexEditor?.annotations;
  const scope = useMemo(() => ({ projectId, alive: true, request: 0, busy: false }), [projectId, api]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const [state, setState] = useState<State>({ projectId, annotations: [], loading: true, busy: false, error: "" });
  const publish = useCallback((patch: Partial<Omit<State, "projectId">>) => {
    if (!scope.alive || currentScope.current !== scope) return;
    setState(current => scope.alive && currentScope.current === scope
      ? { ...(current.projectId === projectId ? current : { projectId, annotations: [], loading: true, busy: false, error: "" }), ...patch }
      : current);
  }, [scope, projectId]);
  const reload = useCallback(async () => {
    const request = ++scope.request;
    publish({ loading: true, error: "" });
    try {
      if (!api) throw new Error(t("annotations.unavailable"));
      const annotations = await api.list(projectId);
      if (scope.request === request) publish({ annotations, loading: false });
    } catch (reason) {
      if (scope.request === request) publish({ loading: false, error: reason instanceof Error ? reason.message : String(reason) });
    }
  }, [api, projectId, scope, publish]);
  useEffect(() => {
    scope.alive = true;
    void reload();
    return () => { scope.alive = false; scope.request += 1; };
  }, [scope, reload]);

  const mutate = useCallback(async <T,>(operation: () => Promise<T>): Promise<T> => {
    if (!scope.alive || currentScope.current !== scope || !api) throw new Error(t("annotations.unavailable"));
    if (scope.busy) throw new Error(t("annotations.busy"));
    scope.busy = true;
    scope.request += 1;
    publish({ busy: true, error: "" });
    try {
      const result = await operation();
      if (scope.alive && currentScope.current === scope) await reload();
      return result;
    } catch (reason) {
      publish({ loading: false, error: reason instanceof Error ? reason.message : String(reason) });
      throw reason;
    } finally { scope.busy = false; publish({ busy: false }); }
  }, [api, scope, publish, reload]);
  const create = useCallback((input: AnnotationInput) => mutate(() => api!.create(projectId, input)), [api, projectId, mutate]);
  const update = useCallback((id: string, text: string) => mutate(() => api!.update(projectId, id, text)), [api, projectId, mutate]);
  const remove = useCallback((id: string) => mutate(() => api!.remove(projectId, id)), [api, projectId, mutate]);
  const current = state.projectId === projectId ? state : { annotations: emptyAnnotations, loading: true, busy: false, error: "" };
  return { annotations: current.annotations, loading: current.loading, busy: current.busy, error: current.error, reload, create, update, remove };
}
