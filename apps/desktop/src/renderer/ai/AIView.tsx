import { AIApprovalCard } from "./AIApprovalCard.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent } from "react";
import { createPortal } from "react-dom";
import type { AIChangeSet, AIConversation, AIMessage, AIContextSnapshotFile, AIStatus, AIModelOption, AIMode } from "@latex-editor/contracts";
import { t } from "../i18n/index.js";
import { useSettings } from "../settings/service.js";
import { ConversationPicker } from "./ConversationPicker.js";
import { AITranscript, type AITranscriptActions } from "./AITranscript.js";
import "./ai.css";
import type { AIApprovalRequest } from "@latex-editor/contracts";
import { PermissionPicker } from "./PermissionPicker.js";
import type { AIApplyResult } from "./changeOperations.js";
import { groupChangeReports, type AIChangeReport } from "./changeReports.js";
import { ReasoningEffortPicker } from "./ReasoningEffortPicker.js";
import type { MathContext } from "../math/types.js";
import { mergeConversation, newestConversation } from "./conversationState.js";
import { useAttachmentDraft } from "./attachmentDraft.js";
import { readAIDraft, writeAIDraft } from "./draftStorage.js";

const AI_LONG_INPUT_THRESHOLD = 12_000;
const EMPTY_MESSAGES: AIMessage[] = [];

export type AIDraftRequest = { text: string };

type Props = {
  projectId: string;
  projectRoot: string;
  mathContext?: MathContext;
  overrides: AIContextSnapshotFile[];
  currentFile?: string;
  currentFileContent?: string;
  selectedText?: string;
  draftRequest?: AIDraftRequest | undefined;
  onDraftRequestHandled?(request: AIDraftRequest): void;
  onApplyChanges(changes: AIChangeSet, hunkIds: string[]): Promise<AIApplyResult>;
  onUndoChanges(changes: AIChangeSet, hunkIds: string[]): Promise<void>;
  onViewChanges(changes: AIChangeSet, path: string): void;
  onReviewChanges?(changes: AIChangeSet[]): void;
  onOpenSettings(): void;
  onOpenFile?(path: string, line?: number): void;
};

export function AIView(props: Props) {
  const api = window.latexEditor?.ai;
  const providers = window.latexEditor?.aiProviders ?? api;
  const preferences = useSettings();
  const [status, setStatus] = useState<AIStatus>();
  const [copilotStatus, setCopilotStatus] = useState<AIStatus>();
  const [models, setModels] = useState<AIModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [snapshot, setSnapshot] = useState<{ conversations: AIConversation[]; changeSets: AIChangeSet[] }>({ conversations: [], changeSets: [] });
  const [activeId, setActiveId] = useState<string>();
  const [mode, setMode] = useState<AIMode>(() => preferences.global("aiDefaultMode"));
  const [executable, setExecutable] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // Keep native typing outside transcript renders; publish only changes needed by composer controls.
  const [initialDraft] = useState(() => readAIDraft(props.projectId));
  const draftProjectIdRef = useRef(props.projectId);
  const draftRef = useRef(initialDraft);
  const draftMounted = useRef(false);
  const handledDraftRequest = useRef<AIDraftRequest | undefined>(undefined);
  const [draftSummary, setDraftSummary] = useState(() => summarizeDraft(initialDraft));
  const draftSummaryRef = useRef(draftSummary);
  const [editingMessageId, setEditingMessageId] = useState<string>();
  const [editedContent, setEditedContent] = useState("");
  const { client: attachmentDraft, attachments, loading: attachmentsLoading } = useAttachmentDraft(api, props.projectId, activeId, reason => setError(messageOf(reason)));
  const [sending, setSending] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const draftPersistenceTimer = useRef<number | undefined>(undefined);
  const composerCaret = useRef<{ start: number; end: number; scrollTop: number } | undefined>(undefined);
  const longDraftFileRef = useRef<{ content: string; path: string } | undefined>(undefined);
  const [taskId, setTaskId] = useState<string>();
  const [canceling, setCanceling] = useState(false);
  const [queueBusyId, setQueueBusyId] = useState<string>();
  const [includeSelection, setIncludeSelection] = useState(Boolean(props.selectedText));
  const [changesBusy, setChangesBusy] = useState(false);
  const [approvals, setApprovals] = useState<AIApprovalRequest[]>([]);
  const [historyDeleting, setHistoryDeleting] = useState(false);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const activeIdRef = useRef(activeId);
  const activeTaskIdRef = useRef<string | undefined>(undefined);
  activeIdRef.current = activeId;
  const activeConversation = snapshot.conversations.find((item) => item.id === activeId);
  const activeMode = activeConversation?.mode ?? mode;
  const modeConversations = useMemo(() => snapshot.conversations.filter((item) => item.mode === activeMode), [snapshot.conversations, activeMode]);
  const activeStatus = activeMode === "chat" ? copilotStatus : status;
  const effortKey = activeMode === "chat" ? "aiCopilotReasoningEffort" : "aiReasoningEffort";
  const selectedModelId = preferences.global(activeMode === "chat" ? "aiCopilotModel" : "aiModel");
  const selectedModel = selectedModelId ? models.find((model) => model.id === selectedModelId) : models.find((model) => model.isDefault);
  const efforts = selectedModel?.supportedReasoningEfforts ?? [];
  const preferredEffort = preferences.global(effortKey);
  const selectedEffort = efforts.some((option) => option.effort === preferredEffort) ? preferredEffort : "";
  const activeChanges = useMemo(() => groupChangeReports(snapshot.changeSets.filter(item => item.conversationId === activeId)), [snapshot.changeSets, activeId]);
  const responseRunning = Boolean(taskId || activeConversation?.activeTaskId) || Boolean(activeConversation?.messages.some((message) => message.status === "streaming"));
  const transcriptMathContext = useRef(props.mathContext);
  if (!sameMathDefinitions(transcriptMathContext.current, props.mathContext)) transcriptMathContext.current = props.mathContext;

  useEffect(() => {
    if (!api || !providers) return;
    let active = true;
    const pending = new Map<string, AIConversation>();
    let updateTimer: number | undefined;
    const flushConversations = () => {
      if (updateTimer !== undefined) window.clearTimeout(updateTimer);
      updateTimer = undefined;
      if (!active || !pending.size) return;
      const updates = new Map(pending);
      pending.clear();
      setSnapshot(current => {
        const byId = new Map(current.conversations.map(conversation => [conversation.id, conversation]));
        let changed = false;
        for (const [id, incoming] of updates) {
          const previous = byId.get(id);
          const conversation = mergeConversation(previous, incoming);
          if (conversation !== previous) { byId.set(id, conversation); changed = true; }
        }
        if (!changed) return current;
        const next = { ...current, conversations: [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt) };
        snapshotRef.current = next;
        return next;
      });
      const incoming = activeIdRef.current ? updates.get(activeIdRef.current) : undefined;
      const conversation = incoming ? newestConversation(snapshotRef.current.conversations.find(item => item.id === incoming.id), incoming) : undefined;
      if (conversation?.activeTaskId) { activeTaskIdRef.current = conversation.activeTaskId; setTaskId(conversation.activeTaskId); }
      else if (conversation && !conversation.messages.some(message => message.status === "streaming")) { activeTaskIdRef.current = undefined; setTaskId(undefined); setCanceling(false); }
    };
    const unsubscribeStatus = providers.onStatus((next) => { if (active) setStatus(next); });
    const unsubscribeUpdate = api.onUpdate((update) => {
      if (!active) return;
      if (update.kind === "conversation") {
        const incoming = update.payload as AIConversation;
        if (incoming.projectId !== props.projectId) return;
        const previous = pending.get(incoming.id) ?? snapshotRef.current.conversations.find(item => item.id === incoming.id);
        const conversation = newestConversation(previous, incoming);
        if (conversation === previous) return;
        pending.set(conversation.id, conversation);
        // Limit token-driven renders; terminal events stay immediate.
        if (!conversation.activeTaskId && !conversation.messages.some(message => message.status === "streaming")) flushConversations();
        else if (updateTimer === undefined) updateTimer = window.setTimeout(flushConversations, 50);
      } else if (update.kind === "changes") {
        const changeSet = update.payload as AIChangeSet;
        setSnapshot((current) => ({ ...current, changeSets: [changeSet, ...current.changeSets.filter((item) => item.id !== changeSet.id)] }));
      } else {
        const approval = update.payload as AIApprovalRequest;
        setApprovals(current => [...current.filter(item => item.id !== approval.id), ...(approval.status === "pending" ? [approval] : [])]);
      }
    });
    void providers.detect().then(async (detected) => {
      if (!active || !detected) return;
      setStatus(detected); setExecutable(detected.executablePath ?? "");
      if (detected.executablePath) void providers.status().then((connected) => { if (active && connected) setStatus(connected); }).catch((reason: unknown) => { if (active) setError(messageOf(reason)); });
    }).catch((reason: unknown) => { if (active) setError(messageOf(reason)); });
    void providers.copilotStatus().then((detected) => { if (active && detected) setCopilotStatus(detected); }).catch((reason: unknown) => { if (active) setError(messageOf(reason)); });
    return () => { active = false; if (updateTimer !== undefined) window.clearTimeout(updateTimer); pending.clear(); unsubscribeStatus(); unsubscribeUpdate(); };
  }, [api, providers, props.projectId]);

  useEffect(() => {
    if (!api) return;
    let active = true;
    void api.approvals(props.projectId).then(value => { if (active) setApprovals(value); }).catch((reason: unknown) => { if (active) setError(messageOf(reason)); });
    void api.conversations(props.projectId).then((value) => {
      if (!active || !value) return;
      const current = snapshotRef.current;
      const conversations = [...value.conversations.map(incoming => mergeConversation(current.conversations.find(item => item.id === incoming.id), incoming)), ...current.conversations.filter(item => item.projectId === props.projectId && !value.conversations.some(incoming => incoming.id === item.id))].sort((a, b) => b.updatedAt - a.updatedAt);
      snapshotRef.current = { ...value, conversations };
      setSnapshot(snapshotRef.current);
      const first = conversations.find(item => item.id === activeIdRef.current) ?? conversations[0];
      setActiveId(first?.id);
      activeIdRef.current = first?.id;
      const runningTask = first?.activeTaskId;
      activeTaskIdRef.current = runningTask; setTaskId(runningTask);
      if (first) setMode(first.mode);
      else setMode(preferences.global("aiDefaultMode"));
    }).catch((reason: unknown) => { if (active) setError(messageOf(reason)); });
    return () => { active = false; };
  }, [api, props.projectId]);

  useEffect(() => {
    if (!providers || activeStatus?.auth !== "signed_in") return;
    let active = true;
    setModelsLoading(true);
    setModels([]);
    const copilot = activeMode === "chat";
    void (copilot ? providers.copilotModels() : providers.models()).then((available) => {
      if (!active) return;
      const next = available ?? [];
      setModels(next);
      const preferenceKey = copilot ? "aiCopilotModel" : "aiModel";
      const selected = preferences.global(preferenceKey);
      if (next.length && selected && !next.some((model) => model.id === selected)) void preferences.set(preferenceKey, "");
    }).catch((reason: unknown) => { if (active) setError(messageOf(reason)); }).finally(() => { if (active) setModelsLoading(false); });
    return () => { active = false; };
  }, [providers, preferences, activeMode, activeStatus?.auth]);

  useEffect(() => {
    if (!providers || activeMode !== "chat" || copilotStatus?.auth !== "authenticating") return;
    let active = true;
    const timer = window.setInterval(() => {
      void providers.copilotStatus().then((next) => {
        if (active && next) setCopilotStatus(next);
      }).catch((reason: unknown) => {
        if (active) setError(messageOf(reason));
      });
    }, 2500);
    return () => { active = false; window.clearInterval(timer); };
  }, [providers, activeMode, copilotStatus?.auth]);

  useEffect(() => { setIncludeSelection(Boolean(props.selectedText)); }, [props.selectedText]);
  useEffect(() => { setEditingMessageId(undefined); setEditedContent(""); }, [activeId, props.projectId]);
  const setDraft = useCallback((value: string) => {
    draftRef.current = value;
    if (composerRef.current && composerRef.current.value !== value) composerRef.current.value = value;
    const summary = summarizeDraft(value);
    if (draftSummaryRef.current.hasText !== summary.hasText || draftSummaryRef.current.long !== summary.long) {
      draftSummaryRef.current = summary;
      setDraftSummary(summary);
    }
    if (longDraftFileRef.current && longDraftFileRef.current.content !== value.trim()) longDraftFileRef.current = undefined;
    if (draftPersistenceTimer.current !== undefined) window.clearTimeout(draftPersistenceTimer.current);
    draftPersistenceTimer.current = window.setTimeout(() => {
      draftPersistenceTimer.current = undefined;
      writeAIDraft(draftProjectIdRef.current, value);
    }, 500);
  }, []);
  useLayoutEffect(() => {
    if (draftProjectIdRef.current === props.projectId) return;
    if (draftPersistenceTimer.current !== undefined) window.clearTimeout(draftPersistenceTimer.current);
    draftPersistenceTimer.current = undefined;
    writeAIDraft(draftProjectIdRef.current, draftRef.current ?? "");
    draftProjectIdRef.current = props.projectId;
    setDraft(readAIDraft(props.projectId));
  }, [props.projectId, setDraft]);
  useEffect(() => {
    const request = props.draftRequest;
    if (!request || handledDraftRequest.current === request) return;
    handledDraftRequest.current = request;
    const current = draftRef.current.trimEnd();
    if (!current.includes(request.text)) setDraft(current ? `${current}\n\n${request.text}` : request.text);
    setIncludeSelection(false);
    composerRef.current?.focus({ preventScroll: true });
    props.onDraftRequestHandled?.(request);
  }, [props.draftRequest, props.onDraftRequestHandled, setDraft]);
  useEffect(() => {
    draftMounted.current = true;
    const flushDraft = () => {
      if (draftPersistenceTimer.current !== undefined) window.clearTimeout(draftPersistenceTimer.current);
      draftPersistenceTimer.current = undefined;
      writeAIDraft(draftProjectIdRef.current, draftRef.current ?? "");
    };
    window.addEventListener("pagehide", flushDraft);
    return () => {
      draftMounted.current = false;
      window.removeEventListener("pagehide", flushDraft);
      flushDraft();
    };
  }, []);
  const toggleComposer = (expanded: boolean) => {
    const input = composerRef.current;
    if (input) composerCaret.current = { start: input.selectionStart, end: input.selectionEnd, scrollTop: input.scrollTop };
    setComposerExpanded(expanded);
  };
  useLayoutEffect(() => {
    const input = composerRef.current;
    if (input && composerCaret.current) {
      input.focus({ preventScroll: true });
      input.setSelectionRange(composerCaret.current.start, composerCaret.current.end);
      input.scrollTop = composerCaret.current.scrollTop;
    }
  }, [composerExpanded]);
  useEffect(() => {
    if (!composerExpanded) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); toggleComposer(false); }
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [composerExpanded]);
  useEffect(() => { setComposerExpanded(false); }, [activeId, props.projectId]);
  useEffect(() => { props.onReviewChanges?.(snapshot.changeSets.filter((item) => item.status === "pending" || item.status === "partially_accepted")); }, [snapshot.changeSets, props.onReviewChanges]);

  const runStatus = async (action: () => Promise<AIStatus | undefined>, connectAfter = false, provider: AIMode = activeMode) => {
    setBusy(true); setError("");
    try {
      const next = await action();
      if (next) {
        if (provider === "chat") setCopilotStatus(next);
        else { setStatus(next); setExecutable(next.executablePath ?? ""); }
        if (connectAfter && next.executablePath) { const connected = await providers?.status(); if (connected) setStatus(connected); }
      }
    } catch (reason) { setError(messageOf(reason)); }
    finally { setBusy(false); }
  };

  const newConversation = async (requestedMode: AIMode) => {
    if (!api) return;
    setError("");
    try {
      const created = await api.createConversation(requestedMode, props.projectId);
      if (!created) return;
      setSnapshot((current) => ({ ...current, conversations: [created, ...current.conversations] }));
      setActiveId(created.id); setMode(requestedMode);
    } catch (reason) { setError(messageOf(reason)); }
  };

  const switchMode = async (requestedMode: AIMode) => {
    setMode(requestedMode);
    const matching = snapshot.conversations.find((item) => item.mode === requestedMode);
    if (matching) setActiveId(matching.id);
    else await newConversation(requestedMode);
  };

  const addAttachments = async () => {
    if (!api || attachmentsLoading || busy) return;
    setError(""); await attachmentDraft?.pick();
  };
  const addPastedAttachments = async (files: File[]) => {
    if (!api || attachmentsLoading || busy) return;
    setError(""); await attachmentDraft?.paste(files);
  };

  const handleComposerPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData.items)
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((file): file is File => Boolean(file));
    if (!files.length) files.push(...Array.from(event.clipboardData.files));
    if (!files.length) return;
    event.preventDefault();
    void addPastedAttachments(files);
  };

  const send = async () => {
    const draft = draftRef.current;
    if (!api || (!draft.trim() && !attachments.length) || busy || attachmentsLoading) return;
    const wasRunning = responseRunning;
    const requestedTaskId = crypto.randomUUID();
    if (!wasRunning) { activeTaskIdRef.current = requestedTaskId; setTaskId(requestedTaskId); setCanceling(false); }
    setBusy(true); setSending(true); setError("");
    try {
      const draftContent = draft.trim() || t("ai.attachmentPrompt");
      const attachmentPayload = await attachmentDraft?.payload();
      let messageContent = draftContent;
      if (draftContent.length > AI_LONG_INPUT_THRESHOLD) {
        const bridge = window.latexEditor;
        if (!bridge) throw new Error(t("ui.AIView.the_project_file_service_is_unavailable"));
        const relativePath = longDraftFileRef.current?.content === draftContent
          ? longDraftFileRef.current.path
          : `.texweave/ai-inputs/chat-input-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.txt`;
        if (!longDraftFileRef.current || longDraftFileRef.current.content !== draftContent) {
          await bridge.files.createFile(props.projectId, relativePath);
          longDraftFileRef.current = { content: draftContent, path: relativePath };
        }
        await bridge.files.write(props.projectId, relativePath, draftContent);
        messageContent = t("ai.longMessagePrompt", { path: relativePath });
      }
      let conversation = activeConversation;
      if (!conversation) {
        conversation = await api.createConversation(activeMode, props.projectId);
        if (!conversation) throw new Error(t("ui.AIView.could_not_create_an_ai_conversation"));
        setSnapshot((current) => ({ ...current, conversations: [conversation!, ...current.conversations] }));
        attachmentDraft?.adoptConversation(conversation.id);
        setActiveId(conversation.id);
        activeIdRef.current = conversation.id;
      }
      const contextText = includeSelection && props.selectedText ? `Current selection in ${props.currentFile ?? "the editor"}:\n${props.selectedText}` : undefined;
      const started = await api.send({ conversationId: conversation.id, taskId: requestedTaskId, projectId: props.projectId, content: messageContent, ...attachmentPayload, ...(contextText ? { contextText } : {}), overrides: props.overrides });
      if (started) {
        const latest = snapshotRef.current.conversations.find((item) => item.id === started.conversation.id);
        const newest = mergeConversation(latest, started.conversation);
        const stillRunning = newest.messages.some((message) => message.status === "streaming");
        const currentTaskId = newest.activeTaskId ?? (stillRunning ? started.taskId || requestedTaskId : undefined);
        activeTaskIdRef.current = currentTaskId;
        setTaskId(currentTaskId);
        if (!stillRunning) setCanceling(false);
        setSnapshot((current) => {
          const existing = current.conversations.find((item) => item.id === started.conversation.id);
          const newest = mergeConversation(existing, started.conversation);
          return { ...current, conversations: [newest, ...current.conversations.filter((item) => item.id !== started.conversation.id)] };
        });
      } else { activeTaskIdRef.current = undefined; setTaskId(undefined); setCanceling(false); }
      if (draftMounted.current && draftProjectIdRef.current === props.projectId && draftRef.current === draft) setDraft("");
      if (attachmentPayload) attachmentDraft?.sent(attachmentPayload);
      longDraftFileRef.current = undefined;
    } catch (reason) { if (!wasRunning) { activeTaskIdRef.current = undefined; setTaskId(undefined); setCanceling(false); } setError(messageOf(reason)); }
    finally { setBusy(false); setSending(false); }
  };

  const editAndResend = async (messageId: string) => {
    if (!api || !activeConversation || !editedContent.trim() || responseRunning || busy) return;
    const requestedTaskId = crypto.randomUUID();
    activeTaskIdRef.current = requestedTaskId;
    setTaskId(requestedTaskId); setCanceling(false); setBusy(true); setSending(true); setError("");
    try {
      const started = await api.send({ conversationId: activeConversation.id, taskId: requestedTaskId, projectId: props.projectId, content: editedContent, overrides: props.overrides, editMessageId: messageId });
      if (!started) throw new Error(t("ai.editUnavailable"));
      const newest = mergeConversation(snapshotRef.current.conversations.find(item => item.id === started.conversation.id), started.conversation);
      const stillRunning = newest.messages.some(message => message.status === "streaming");
      const currentTaskId = stillRunning ? started.taskId || requestedTaskId : undefined;
      activeTaskIdRef.current = currentTaskId; setTaskId(currentTaskId); setCanceling(false);
      const cutoff = activeConversation.messages.find(message => message.id === messageId)?.createdAt ?? 0;
      const nextSnapshot = { ...snapshotRef.current, conversations: [newest, ...snapshotRef.current.conversations.filter(item => item.id !== newest.id)], changeSets: snapshotRef.current.changeSets.filter(item => item.conversationId !== newest.id || item.createdAt < cutoff) };
      snapshotRef.current = nextSnapshot;
      setSnapshot(nextSnapshot);
      setEditingMessageId(undefined); setEditedContent("");
    } catch (reason) { activeTaskIdRef.current = undefined; setTaskId(undefined); setCanceling(false); setError(messageOf(reason)); }
    finally { setBusy(false); setSending(false); }
  };

  const cancel = async () => {
    const currentTaskId = activeTaskIdRef.current ?? taskId;
    if (!api || !currentTaskId || canceling) return;
    setCanceling(true);
    try { await api.cancel(currentTaskId); } catch (reason) { setError(messageOf(reason)); }
    finally { setCanceling(false); }
  };

  const operateQueue = async (messageId: string, immediately: boolean) => {
    if (!api || !activeConversation || queueBusyId || canceling) return;
    setQueueBusyId(messageId); setError("");
    if (immediately && responseRunning) setCanceling(true);
    try {
      if (immediately) {
        const started = await api.sendQueued(activeConversation.id, messageId);
        if (started) {
          const newest = mergeConversation(snapshotRef.current.conversations.find(item => item.id === started.conversation.id), started.conversation);
          const next = { ...snapshotRef.current, conversations: [newest, ...snapshotRef.current.conversations.filter(item => item.id !== newest.id)] };
          snapshotRef.current = next; setSnapshot(next);
          activeTaskIdRef.current = newest.activeTaskId; setTaskId(newest.activeTaskId);
        }
      } else await api.removeQueued(activeConversation.id, messageId);
    } catch (reason) { setError(messageOf(reason)); }
    finally { setQueueBusyId(undefined); if (immediately) setCanceling(false); }
  };

  const reviewChanges = async (report: AIChangeReport, requestedIds: string[], keep: boolean) => {
    if (!api || changesBusy) return;
    setChangesBusy(true); setError(""); setNotice("");
    let failedChangeSet = report.members[0]!;
    try {
      const selectedIds = new Set(requestedIds);
      const members = keep ? report.members : report.members.slice().reverse();
      for (const changeSet of members) {
        const ids = changeSet.files.flatMap(file => file.hunks.filter(hunk => hunk.decision === "pending" && selectedIds.has(hunk.id)).map(hunk => hunk.id));
        if (!ids.length) continue;
        failedChangeSet = changeSet;
        if (keep) {
          const selected = new Set(ids);
          const appliedIds: string[] = [];
          const unapplied = changeSet.files.flatMap(file => file.hunks.filter(hunk => selected.has(hunk.id) && hunk.decision === "pending").map(hunk => hunk.id));
          let staleStructureIds: string[] = [];
          if (unapplied.length) {
            const result = await props.onApplyChanges(changeSet, unapplied);
            appliedIds.push(...result.appliedIds);
            staleStructureIds = result.staleStructureIds;
          }
          const accepted = new Set(appliedIds);
          const stale = new Set(staleStructureIds);
          const decisions: Record<string, "accepted" | "rejected"> = {};
          for (const id of ids) {
            if (accepted.has(id)) decisions[id] = "accepted";
            else if (stale.has(id)) decisions[id] = "rejected";
          }
          const resolved = await api.resolveChangeSet(changeSet.id, decisions, true);
          if (!resolved) throw new Error(t("ai.changeUnavailable"));
          if (resolved) setSnapshot(current => ({ ...current, changeSets: current.changeSets.map(item => item.id === resolved.id ? resolved : item) }));
          if (staleStructureIds.length) setNotice(t("ai.staleStructureDiscarded", { count: staleStructureIds.length }));
        } else await props.onUndoChanges(changeSet, ids);
        if (!keep) {
          const decisions = Object.fromEntries(ids.map(id => [id, "rejected" as const]));
          const resolved = await api.resolveChangeSet(changeSet.id, decisions, false);
          if (!resolved) throw new Error(t("ai.changeUnavailable"));
          if (resolved) setSnapshot(current => ({ ...current, changeSets: current.changeSets.map(item => item.id === resolved.id ? resolved : item) }));
        }
      }
    } catch (reason) {
      const message = messageOf(reason);
      setError(message);
      try {
        const failed = await api.markChangeSetApplied(failedChangeSet.id, [], message);
        if (failed) setSnapshot(current => ({ ...current, changeSets: current.changeSets.map(item => item.id === failed.id ? failed : item) }));
      } catch { /* Keep the local error visible if the history service is unavailable. */ }
    }
    finally { setChangesBusy(false); }
  };
  const dismissChangeReport = async (report: AIChangeReport) => {
    if (!api || changesBusy) return;
    setChangesBusy(true);
    try {
      const ids = report.members.map(changeSet => changeSet.id);
      await api.dismissChangeSet(ids);
      const removed = new Set(ids);
      setSnapshot(current => ({ ...current, changeSets: current.changeSets.filter(item => !removed.has(item.id)) }));
    } catch (reason) { setError(messageOf(reason)); }
    finally { setChangesBusy(false); }
  };
  const renameConversation = async (id: string, title: string) => {
    const renamed = await api?.renameConversation(id, title);
    if (renamed) setSnapshot(current => ({ ...current, conversations: current.conversations.map(item => item.id === id ? renamed : item) }));
  };
  const resolveApproval = async (id: string, allow: boolean) => {
    try { await api?.resolveApproval(id, allow); }
    catch (reason) { setError(messageOf(reason)); }
  };
  const removeConversations = async (ids: string[]) => {
    if (!api || historyDeleting) return;
    const removed = new Set<string>();
    setHistoryDeleting(true);
    try {
      for (const id of ids) { await api.removeConversation(id); removed.add(id); }
    } finally {
      // Prune only confirmed deletions from the latest state, including when a
      // later deletion fails or a streaming update arrives during this batch.
      setSnapshot((current) => ({ conversations: current.conversations.filter((item) => !removed.has(item.id)), changeSets: current.changeSets.filter((item) => !removed.has(item.conversationId)) }));
      if (activeIdRef.current && removed.has(activeIdRef.current)) {
        setActiveId(snapshotRef.current.conversations.find((item) => !removed.has(item.id) && item.mode === activeMode)?.id);
        setMode(activeMode);
      }
      setHistoryDeleting(false);
    }
  };

  const transcriptHandlers = useRef({ props, reviewChanges, dismissChangeReport, editAndResend });
  transcriptHandlers.current = { props, reviewChanges, dismissChangeReport, editAndResend };
  const transcriptActions = useMemo<AITranscriptActions>(() => ({
    keep: (changes, ids) => { void transcriptHandlers.current.reviewChanges(changes, ids, true); },
    discard: (changes, ids) => { void transcriptHandlers.current.reviewChanges(changes, ids, false); },
    view: (changes, path) => transcriptHandlers.current.props.onViewChanges(changes, path),
    dismiss: changes => { void transcriptHandlers.current.dismissChangeReport(changes); },
    openFile: (path, line) => {
      const open = transcriptHandlers.current.props.onOpenFile;
      if (open) open(path, line);
      else window.dispatchEvent(new CustomEvent("texweave:ai-open-file", { detail: { path, line } }));
    },
    startEdit: message => { setEditingMessageId(message.id); setEditedContent(message.content); setError(""); },
    changeEdit: setEditedContent,
    cancelEdit: () => { setEditingMessageId(undefined); setEditedContent(""); },
    resend: id => { void transcriptHandlers.current.editAndResend(id); },
    error: reason => setError(messageOf(reason))
  }), []);

  if (!api || !providers) return null;

  const composer = <div className={`ai-composer${composerExpanded ? " expanded" : ""}`}>
          <button type="button" className="ai-composer-expand" aria-expanded={composerExpanded} title={t(composerExpanded ? "ai.composerCollapse" : "ai.composerExpand")} aria-label={t(composerExpanded ? "ai.composerCollapse" : "ai.composerExpand")} onMouseDown={event => event.preventDefault()} onClick={() => toggleComposer(!composerExpanded)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d={composerExpanded ? "M9 3v6H3m18 6h-6v6M3 9l6-6m6 18 6-6" : "M15 3h6v6M3 15v6h6M21 3l-7 7M3 21l7-7"}/></svg></button>
          <textarea ref={composerRef} rows={1} defaultValue={draftRef.current} onChange={(event) => setDraft(event.target.value)} onPaste={handleComposerPaste} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} placeholder={t("ai.messagePlaceholder")} aria-label={t("ai.messagePlaceholder")}/>
          {attachments.length > 0 && <div className="ai-draft-attachments">{attachments.map((attachment) => <span className="ai-attachment-chip" key={attachment.id} title={`${attachment.name} · ${(attachment.size / 1024).toFixed(1)} KB`}><span>▧ {attachment.name}</span><button aria-label={t("ai.removeAttachment", { name: attachment.name })} disabled={sending} onClick={() => void attachmentDraft?.remove(attachment.id)}>×</button></span>)}</div>}
          <div className="ai-composer-actions">
            <button className="ai-add-attachment" title={t("ai.addAttachment")} aria-label={t("ai.addAttachment")} disabled={busy || attachmentsLoading} onClick={() => void addAttachments()}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
            <PermissionPicker value={preferences.global("aiPermissionMode")} disabled={busy || responseRunning} onChange={mode => void preferences.set("aiPermissionMode", mode)}/>
            <select className="ai-composer-model" aria-label={t("ai.model")} title={t("ai.model")} value={selectedModelId} disabled={modelsLoading || busy || responseRunning} onChange={(event) => void preferences.set(activeMode === "chat" ? "aiCopilotModel" : "aiModel", event.target.value)}><option value="">{t(modelsLoading ? "ai.loadingModels" : "ai.defaultModel")}</option>{models.map((model) => <option key={model.id} value={model.id}>{model.name}{model.isDefault ? ` (${t("ai.recommended")})` : ""}</option>)}</select>
            <ReasoningEffortPicker value={selectedEffort} defaultEffort={selectedModel?.defaultReasoningEffort} efforts={efforts} modelName={selectedModel?.name ?? t("ai.defaultModel")} disabled={modelsLoading || busy || responseRunning} onChange={effort => void preferences.set(effortKey, effort)}/>
            {responseRunning && <button className="ai-send-button stopping" title={t(canceling ? "ai.stopping" : "ai.stop")} aria-label={t(canceling ? "ai.stopping" : "ai.stop")} disabled={!taskId || canceling} onClick={() => void cancel()}><svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><rect x="4" y="4" width="12" height="12" rx="2"/></svg></button>}
            {(!responseRunning || draftSummary.hasText || attachments.length > 0) && <button className="ai-send-button" title={t(responseRunning ? "ai.queueMessage" : "ai.send")} aria-label={t(responseRunning ? "ai.queueMessage" : "ai.send")} disabled={busy || attachmentsLoading || (!draftSummary.hasText && !attachments.length)} onClick={() => void send()}><svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg></button>}
          </div>
        </div>;

  return <section className="ai-sidebar" aria-label={t("ai.title")}>
    <div className="ai-workspace-controls ai-conversation-heading">
      <ConversationPicker key={`${props.projectId}:${activeMode}`} conversations={modeConversations} activeId={activeId} disabled={busy || historyDeleting || Boolean(taskId)} protectedId={busy || taskId ? activeId : undefined} onSelect={(id) => { setActiveId(id); setMode(activeMode); }} onNew={() => void newConversation(activeMode)} onRename={renameConversation} onDelete={removeConversations}/>
      <div className="ai-provider-account-row"><div className="ai-mode-switch" role="tablist"><button role="tab" aria-selected={activeMode === "chat"} className={activeMode === "chat" ? "active" : ""} disabled={busy || historyDeleting || Boolean(taskId)} onClick={() => void switchMode("chat")}>{t("ai.copilot")}</button><button role="tab" aria-selected={activeMode === "codex"} className={activeMode === "codex" ? "active" : ""} disabled={busy || historyDeleting || Boolean(taskId)} onClick={() => void switchMode("codex")}>{t("ai.codex")}</button></div>{activeStatus?.auth === "signed_in" && <div className="ai-account-line"><span className="ai-status-dot ready" title={t("ai.signedIn")}/><span className="ai-account-name" title={activeStatus.accountLabel ?? t("ai.signedIn")}>{activeStatus.accountLabel ?? t(activeMode === "chat" ? "ai.copilotAccount" : "ai.chatgptAccount")}</span><button className="ai-quiet-action ai-settings-icon" title={t("ai.settings")} aria-label={t("ai.settings")} onClick={props.onOpenSettings}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="m9 3-1 3-3 1-2 3 2 2-1 3 3 2 3-1 2 2 3-1 1-3 3-1 1-3-2-2 1-3-3-2-3 1Z"/></svg></button><button className="ai-quiet-action ai-sign-out" title={t("ai.signOut")} aria-label={t("ai.signOut")} disabled={busy || responseRunning} onClick={() => void runStatus(() => activeMode === "chat" ? providers.logoutCopilot() : providers.logout(), false, activeMode)}><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 4H4v16h5m5-13 5 5-5 5m-5-5h10"/></svg></button></div>}</div>
    </div>

    {!activeStatus && <div className="ai-connect-scroll"><p>{t("ai.checking")}</p></div>}
    {activeStatus && activeStatus.auth !== "signed_in" && <div className="ai-connect-scroll"><div className="ai-connect-card">
      <strong>{activeMode === "chat" ? t(activeStatus.process === "not_detected" ? "ai.copilotRequired" : "ai.copilotConnectTitle") : t(activeStatus.process === "not_detected" ? "ai.codexRequired" : activeStatus.process === "crashed" ? "ai.connectionFailed" : "ai.connectTitle")}</strong>
      <p>{activeMode === "chat" ? t(activeStatus.process === "not_detected" ? "ai.copilotRequiredHint" : "ai.copilotConnectHint") : t(activeStatus.process === "not_detected" ? "ai.codexRequiredHint" : activeStatus.process === "crashed" ? "ai.connectionFailedHint" : "ai.connectHint")}</p>
      {activeMode === "codex" && activeStatus.executablePath && <small className="ai-cli-path" title={activeStatus.executablePath}>{t("ai.cliDetected")}<br/>{activeStatus.executablePath}</small>}
      {activeMode === "codex" && (activeStatus.process === "not_detected" || activeStatus.process === "crashed") && <label className="ai-executable-field">{t("ai.executablePath")}<input value={executable} onChange={(event) => setExecutable(event.target.value)} placeholder="codex.exe" spellCheck={false}/><button disabled={busy || !executable.trim()} onClick={() => void runStatus(() => providers.setExecutable(executable.trim()), true, "codex")}>{t("ai.savePath")}</button></label>}
      {activeMode === "chat" && activeStatus.process === "not_detected" && <button className="primary-button" disabled={busy} onClick={() => void runStatus(() => providers.installCopilot(), false, "chat")}>{t(busy ? "ai.installingCopilot" : "ai.installCopilot")}</button>}
      {activeMode === "chat" && activeStatus.executablePath && <button className="primary-button" disabled={busy || activeStatus.auth === "authenticating"} onClick={() => void runStatus(() => providers.loginCopilot(), false, "chat")}>{t(activeStatus.auth === "authenticating" ? "ai.signingIn" : "ai.signInGitHub")}</button>}
      {activeMode === "codex" && (activeStatus.process === "not_detected" || activeStatus.process === "crashed") && <button className="primary-button" disabled={busy} onClick={() => void runStatus(() => providers.install(activeStatus.process === "crashed"), true, "codex")}>{t(busy ? "ai.installing" : "ai.installCodex")}</button>}
      {activeMode === "codex" && activeStatus.process !== "not_detected" && activeStatus.process !== "crashed" && <button className="primary-button" disabled={busy || activeStatus.process === "starting" || activeStatus.auth === "authenticating"} onClick={() => void runStatus(() => providers.login(), false, "codex")}>{t(activeStatus.auth === "authenticating" ? "ai.signingIn" : "ai.signIn")}</button>}
      {activeMode === "codex" && <button className="secondary-button" onClick={props.onOpenSettings}>{t("ai.environmentTitle")}</button>}
      <button className="secondary-button ai-recheck" disabled={busy || (activeMode === "codex" && activeStatus.auth === "authenticating")} onClick={() => void runStatus(() => activeMode === "chat" ? providers.copilotStatus() : providers.detect(), false, activeMode)}>{t("ai.detectAgain")}</button>
    </div>{(error || activeStatus.error) && <div className="inline-error ai-error" role="alert">{error || activeStatus.error}</div>}</div>}
    {activeStatus?.auth === "signed_in" && <>
      <AITranscript conversationId={activeId} messages={activeConversation?.messages ?? EMPTY_MESSAGES} changes={activeChanges}
        projectRoot={props.projectRoot} mathContext={transcriptMathContext.current} readyKey={activeMode === "chat" ? "ai.chatReady" : "ai.codexReady"}
        busy={busy} changesBusy={changesBusy} sending={sending} responseRunning={responseRunning} hasQueuedMessages={Boolean(activeConversation?.queuedMessages?.length)}
        editingMessageId={editingMessageId} editedContent={editedContent} actions={transcriptActions}/>
      <footer className="ai-composer-dock">
        {!!activeConversation?.queuedMessages?.length && <section className="ai-message-queue" aria-label={t("ai.queueTitle")}>
          <header><strong>{t("ai.queueTitle")}</strong><span>{activeConversation.queuedMessages.length}{activeConversation.queuePaused ? ` · ${t("ai.queuePaused")}` : ""}</span></header>
          <ol>{activeConversation.queuedMessages.map(queued => <li key={queued.id}>
            <div className="ai-queued-message-content"><p title={queued.content}>{queued.content}</p>{!!queued.attachments?.length && <small>{queued.attachments.map(item => item.name).join(", ")}</small>}{queued.error && <small className="ai-queue-error">{messageOf(queued.error)}</small>}</div>
            <button type="button" disabled={!!queueBusyId || canceling || busy} title={t("ai.queueSendNow")} aria-label={t("ai.queueSendNow")} onClick={() => void operateQueue(queued.id, true)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4m-6 6 6-6 6 6M5 20h14"/></svg></button>
            <button type="button" disabled={!!queueBusyId || canceling || busy} title={t("ai.queueRemove")} aria-label={t("ai.queueRemove")} onClick={() => void operateQueue(queued.id, false)}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6"/></svg></button>
          </li>)}</ol>
        </section>}
        {approvals.filter(request => request.conversationId === activeId).map(request => <AIApprovalCard key={request.id} request={request} onResolve={resolveApproval}/>)}
        {props.selectedText && <div className="ai-context-options"><label><input type="checkbox" checked={includeSelection} onChange={(event) => setIncludeSelection(event.target.checked)}/>{t("ai.includeSelection")}</label></div>}
          {(error || activeStatus.error) && <div className="inline-error ai-error" role="alert">{error || activeStatus.error}</div>}
          {notice && <div className="ai-resolution-notice" role="status">{notice}</div>}
        {draftSummary.long && <div className="ai-long-input-note">{t("ai.longMessageHint")}</div>}
        {composerExpanded ? createPortal(<div className="ai-composer-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) toggleComposer(false); }}><section className="ai-composer-expanded-panel" role="dialog" aria-modal="true" aria-label={t("ai.composerExpand")}>{composer}</section></div>, document.body) : composer}
      </footer>
    </>}
  </section>;
}

function summarizeDraft(value: string): { hasText: boolean; long: boolean } {
  const trimmed = value.trim();
  return { hasText: Boolean(trimmed), long: trimmed.length > AI_LONG_INPUT_THRESHOLD };
}

function sameMathDefinitions(a: MathContext | undefined, b: MathContext | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const equal = (before: Record<string, string>, after: Record<string, string>) => {
    if (before === after) return true;
    const keys = Object.keys(before);
    return keys.length === Object.keys(after).length && keys.every(key => before[key] === after[key]);
  };
  return equal(a.macros, b.macros) && equal(a.operators, b.operators);
}

function messageOf(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason);
  const key = ["ai.queueFull", "ai.queueInterrupted", "ai.queueAttachmentsUnavailable"].find(key => message === key || message.endsWith(`: ${key}`));
  return key ? t(key) : message;
}
