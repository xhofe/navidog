import { signal } from "nsh";
import { t } from "nsh/i18n";
import {
  nativeApi,
  type AiApprovalMode,
  type AiChatMessage,
  type AiConversation,
  type AiConversationSummary,
  type AiMentionInput,
  type AiMode,
  type AiProfile,
  type AiReasoningStep,
  type AiSettingsConfig,
  type AiStreamEvent,
  type AiTestResult,
  type AiTurnRequest,
  type SqlRiskLevel,
} from "../lib/native";
import {
  activeConnectionId,
  activeDatabase,
  activeSchema,
  getConnectionById,
  isVaultLockedError,
  masterUnlockPrompt,
  refreshVaultStatus,
  vaultStatus,
} from "./connections";
import {
  getActiveQueryBridge,
  openAiPanel,
  openWorkspaceTab,
  resolveActiveParentWindowId,
} from "./workspace";

export const AI_GLOBAL_CONNECTION_ID = "__global__";

export interface AiScope {
  connectionId: string;
  realConnectionId: string | null;
  database: string | null;
  schema: string | null;
}

export interface AiDraftMention extends AiMentionInput {
  /** Tracks which scope produced this attachment so stale mentions never leak across connections/databases. */
  sourceConnectionId?: string | null;
  sourceDatabase?: string | null;
  sourceSchema?: string | null;
}

export interface AiModelChoice {
  value: string;
  profileId: string;
  profileName: string;
  model: string;
  label: string;
}

export interface PendingAiApproval {
  approvalId: string;
  callId: string;
  toolName: string;
  sql: string;
  riskLevel: SqlRiskLevel;
  riskReason: string;
  connectionId: string;
  database?: string | null;
}

export const aiProfiles = signal<AiProfile[]>([]);
export const aiSettings = signal<AiSettingsConfig>({
  activeProfileId: null,
  activeModel: null,
  defaultMode: "agent",
  approvalMode: "read-auto",
  maxSchemaTables: 25,
  maxAgentSteps: 100,
});
export const aiMode = signal<AiMode>("agent");
export const aiApprovalMode = signal<AiApprovalMode>("read-auto");
export const aiConversations = signal<AiConversationSummary[]>([]);
export const activeAiConversation = signal<AiConversation | null>(null);
export const aiConversationScopeConnId = signal<string>(AI_GLOBAL_CONNECTION_ID);

export const aiStreaming = signal(false);
export const aiStreamSteps = signal<AiReasoningStep[]>([]);
export const aiThinkingActive = signal(false);
export const aiPendingApproval = signal<PendingAiApproval | null>(null);
export const aiStepLimit = signal<{ conversationId: string; stepsUsed: number } | null>(null);
export const aiError = signal<string | null>(null);
export const aiCanRetry = signal(false);
export const aiDraftPrompt = signal("");
export const aiMentions = signal<AiDraftMention[]>([]);

let aiHydrated = false;
let currentRunId: string | null = null;
let currentRunPromise: Promise<void> | null = null;
let currentRunScopeConnId: string | null = null;
let currentRunConvId: string | null = null;
let activeViewGeneration = 0;
let lastRequestPayload: AiTurnRequest | null = null;
let lastTurnConvId: string | null = null;
let lastTurnSavedUserMessage = false;

// Plain JS streaming accumulators flushed at ~32ms cadence to avoid per-token reactive churn.
let pendingTextBuf = "";
let pendingReasoningBuf = "";
let streamFlushTimer: ReturnType<typeof setTimeout> | null = null;

function appendStreamStepChunk(kind: "reasoning" | "text", chunk: string): void {
  if (!chunk) return;
  aiStreamSteps.update((list) => {
    const last = list[list.length - 1];
    if (last && last.type === kind) {
      return [...list.slice(0, -1), { type: kind, text: last.text + chunk }];
    }
    return [...list, { type: kind, text: chunk }];
  });
}

function clearPendingStreamBuffers(): void {
  if (streamFlushTimer) {
    clearTimeout(streamFlushTimer);
    streamFlushTimer = null;
  }
  pendingTextBuf = "";
  pendingReasoningBuf = "";
}

function flushStreamBuffers(): void {
  if (streamFlushTimer) {
    clearTimeout(streamFlushTimer);
    streamFlushTimer = null;
  }
  if (pendingReasoningBuf) {
    const chunk = pendingReasoningBuf;
    pendingReasoningBuf = "";
    appendStreamStepChunk("reasoning", chunk);
  }
  if (pendingTextBuf) {
    const chunk = pendingTextBuf;
    pendingTextBuf = "";
    appendStreamStepChunk("text", chunk);
  }
}

function extractVisibleTextFromSteps(steps: AiReasoningStep[]): string {
  const parts: string[] = [];
  for (const step of steps) {
    if (step.type === "text" && step.text.trim().length > 0) {
      parts.push(step.text);
    }
  }
  return parts.join("\n\n");
}

function scheduleStreamFlush(): void {
  if (streamFlushTimer) return;
  streamFlushTimer = setTimeout(flushStreamBuffers, 32);
}

/**
 * Single source of truth for the active AI database scope across the AI panel,
 * composer mentions, history filtering, and turn execution.
 * Always keeps `(connectionId, database, schema)` from the same source so
 * a Navigator schema (e.g. Postgres) never leaks onto a different Query connection (e.g. SQLite).
 */
export function getEffectiveAiScope(): AiScope {
  const bridge = getActiveQueryBridge();
  const bridgeScope = bridge?.getConnectionScope();
  if (bridgeScope?.connectionId) {
    const conn = getConnectionById(bridgeScope.connectionId);
    return {
      connectionId: bridgeScope.connectionId,
      realConnectionId: bridgeScope.connectionId,
      database: bridgeScope.database || conn?.database || null,
      schema: bridgeScope.schema || null,
    };
  }
  const realConnId = activeConnectionId() || null;
  if (realConnId) {
    const conn = getConnectionById(realConnId);
    return {
      connectionId: realConnId,
      realConnectionId: realConnId,
      database: activeDatabase() || conn?.database || null,
      schema: activeSchema() || null,
    };
  }
  return {
    connectionId: AI_GLOBAL_CONNECTION_ID,
    realConnectionId: null,
    database: null,
    schema: null,
  };
}

/**
 * Returns the bound scope of the active conversation when one is open,
 * otherwise falls back to `getEffectiveAiScope()`.
 * Keeps header display, `@` catalog mentions, and turn requests aligned on the exact same database.
 */
export function getActiveAiTargetScope(): AiScope {
  const conv = activeAiConversation();
  if (conv) {
    const realConnId = conv.connectionId === AI_GLOBAL_CONNECTION_ID ? null : conv.connectionId;
    return {
      connectionId: conv.connectionId,
      realConnectionId: realConnId,
      database: conv.database ?? null,
      schema: conv.schema ?? null,
    };
  }
  return getEffectiveAiScope();
}

export function getActiveAiProfile(): AiProfile | null {
  const list = aiProfiles();
  if (list.length === 0) return null;
  const activeId = aiSettings().activeProfileId;
  return list.find((p) => p.id === activeId) ?? list[0] ?? null;
}

export function getActiveAiModel(): string {
  const profile = getActiveAiProfile();
  if (!profile) return "";
  const preferred = aiSettings().activeModel?.trim();
  if (preferred && profile.models.includes(preferred)) {
    return preferred;
  }
  return profile.models[0] ?? "";
}

export function getActiveAiModelKey(): string {
  const profile = getActiveAiProfile();
  const model = getActiveAiModel();
  return profile && model ? `${profile.id}::${model}` : "";
}

export function getAiModelChoices(): AiModelChoice[] {
  const profiles = aiProfiles();
  const multiProfile = profiles.length > 1;
  const choices: AiModelChoice[] = [];
  for (const profile of profiles) {
    for (const model of profile.models) {
      const clean = model.trim();
      if (!clean) continue;
      choices.push({
        value: `${profile.id}::${clean}`,
        profileId: profile.id,
        profileName: profile.name,
        model: clean,
        label: multiProfile ? `${profile.name} / ${clean}` : clean,
      });
    }
  }
  return choices;
}

export function hydrateAiState(): void {
  if (aiHydrated) return;
  aiHydrated = true;
  refreshAiConfig();
  refreshAiConversations(getEffectiveAiScope().connectionId);
}

export function refreshAiConfig(): void {
  try {
    const profiles = nativeApi.listAiProfiles();
    aiProfiles.set(profiles);
    const cfg = nativeApi.getAiSettings();
    aiSettings.set(cfg);
    aiMode.set(cfg.defaultMode);
    aiApprovalMode.set(cfg.approvalMode);
  } catch {
    // Keep clean defaults if config files are missing.
  }
}

export function updateAiSettings(patch: Partial<AiSettingsConfig>): void {
  const next: AiSettingsConfig = { ...aiSettings(), ...patch };
  aiSettings.set(next);
  if (patch.defaultMode) aiMode.set(patch.defaultMode);
  if (patch.approvalMode) aiApprovalMode.set(patch.approvalMode);
  try {
    nativeApi.saveAiSettings(next);
  } catch (err) {
    aiError.set(err instanceof Error ? err.message : String(err));
  }
}

export function setActiveAiProfile(profileId: string, model?: string | null): void {
  const profile = aiProfiles().find((p) => p.id === profileId);
  const nextModel =
    model && profile?.models.includes(model)
      ? model
      : profile?.models[0] ?? null;
  updateAiSettings({ activeProfileId: profileId, activeModel: nextModel });
}

export function setActiveAiModelSelection(choiceKey: string): void {
  const sep = choiceKey.indexOf("::");
  if (sep <= 0) return;
  const profileId = choiceKey.slice(0, sep);
  const model = choiceKey.slice(sep + 2);
  setActiveAiProfile(profileId, model);
}

export function setAiMode(mode: AiMode): void {
  aiMode.set(mode);
  updateAiSettings({ defaultMode: mode });
}

export function setAiApprovalMode(mode: AiApprovalMode): void {
  aiApprovalMode.set(mode);
  updateAiSettings({ approvalMode: mode });
}

export function saveAiProfileItem(
  profile: AiProfile,
  apiKey?: string | null,
  clearApiKey = false,
): { ok: boolean; error?: string; locked?: boolean } {
  try {
    const updated = nativeApi.saveAiProfile(profile, apiKey, clearApiKey);
    aiProfiles.set(updated);
    const cfg = aiSettings();
    const saved =
      updated.find((p) => p.id === profile.id) ??
      updated.find((p) => p.name === profile.name) ??
      updated[updated.length - 1];
    if (!cfg.activeProfileId && saved) {
      updateAiSettings({
        activeProfileId: saved.id,
        activeModel: saved.models[0] ?? null,
      });
    } else if (saved && cfg.activeProfileId === saved.id) {
      if (!cfg.activeModel || !saved.models.includes(cfg.activeModel)) {
        updateAiSettings({ activeModel: saved.models[0] ?? null });
      }
    }
    return { ok: true };
  } catch (err) {
    if (isVaultLockedError(err)) {
      return { ok: false, locked: true, error: err instanceof Error ? err.message : String(err) };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function deleteAiProfileItem(id: string): void {
  try {
    const updated = nativeApi.deleteAiProfile(id);
    aiProfiles.set(updated);
    const cfg = nativeApi.getAiSettings();
    aiSettings.set(cfg);
  } catch (err) {
    aiError.set(err instanceof Error ? err.message : String(err));
  }
}

export async function testAiProfileItem(
  profile: AiProfile,
  apiKeyOverride?: string | null,
): Promise<AiTestResult & { locked?: boolean }> {
  try {
    return await nativeApi.testAiProfile(profile, apiKeyOverride);
  } catch (err) {
    if (isVaultLockedError(err)) {
      return {
        ok: false,
        locked: true,
        message: err instanceof Error ? err.message : String(err),
        latencyMs: 0,
      };
    }
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      latencyMs: 0,
    };
  }
}

export async function fetchAiModelsForProfile(
  profile: AiProfile,
  apiKeyOverride?: string | null,
): Promise<string[]> {
  return nativeApi.fetchAiModels(profile, apiKeyOverride);
}

export function refreshAiConversations(connectionId?: string): void {
  const scope = connectionId || getEffectiveAiScope().connectionId;
  aiConversationScopeConnId.set(scope);
  try {
    const list = nativeApi.listAiConversations(scope);
    aiConversations.set(list);
    const cur = activeAiConversation();
    if (cur && cur.connectionId !== scope) {
      if (!aiStreaming()) {
        activeAiConversation.set(null);
        aiError.set(null);
        aiCanRetry.set(false);
        aiStepLimit.set(null);
      }
    }
  } catch {
    aiConversations.set([]);
  }
}

export function selectAiConversation(id: string): void {
  if (aiStreaming()) return;
  activeViewGeneration++;
  clearPendingStreamBuffers();
  try {
    const loaded = nativeApi.loadAiConversation(id);
    activeAiConversation.set(loaded);
    if (loaded) {
      aiMode.set(loaded.mode);
    }
    aiStreamSteps.set([]);
    aiThinkingActive.set(false);
    aiError.set(null);
    aiCanRetry.set(false);
    aiStepLimit.set(null);
  } catch (err) {
    aiError.set(err instanceof Error ? err.message : String(err));
  }
}

export function startNewAiChat(): void {
  // Invalidate any in-flight run's ownership and cancel pending flushes before cancelling
  // so neither a queued timer nor the finalizer can leak old output into the fresh chat.
  activeViewGeneration++;
  clearPendingStreamBuffers();
  if (aiStreaming()) stopAiTurn();
  activeAiConversation.set(null);
  aiStreamSteps.set([]);
  aiThinkingActive.set(false);
  aiPendingApproval.set(null);
  aiStepLimit.set(null);
  aiError.set(null);
  aiCanRetry.set(false);
  lastRequestPayload = null;
  lastTurnConvId = null;
  lastTurnSavedUserMessage = false;
}

export async function deleteAiConversationItem(id: string): Promise<void> {
  const inflight = currentRunPromise;
  const inflightMatchesItem = Boolean(
    inflight &&
      (currentRunConvId === id ||
        lastTurnConvId === id ||
        activeAiConversation()?.id === id),
  );
  const wasActive = activeAiConversation()?.id === id;

  if (inflightMatchesItem) {
    activeViewGeneration++;
    clearPendingStreamBuffers();
    if (aiStreaming()) stopAiTurn();
    aiStreamSteps.set([]);
    aiThinkingActive.set(false);
    aiPendingApproval.set(null);
  }
  if (wasActive || inflightMatchesItem) {
    activeAiConversation.set(null);
    aiStepLimit.set(null);
  }
  if (
    wasActive ||
    inflightMatchesItem ||
    id === lastTurnConvId ||
    lastRequestPayload?.conversationId === id
  ) {
    lastRequestPayload = null;
    lastTurnConvId = null;
    lastTurnSavedUserMessage = false;
    aiCanRetry.set(false);
    aiError.set(null);
    aiStepLimit.set(null);
  }
  if (inflightMatchesItem && inflight) {
    try {
      await inflight;
    } catch {
      // Ignore cancellation / turn errors before deleting the conversation file.
    }
  }
  try {
    nativeApi.deleteAiConversation(id);
    refreshAiConversations(aiConversationScopeConnId());
  } catch (err) {
    aiError.set(err instanceof Error ? err.message : String(err));
  }
}

export async function clearAiConversationsForCurrentScope(): Promise<void> {
  const scope = aiConversationScopeConnId();
  const inflight = currentRunPromise;
  const inflightMatchesScope = Boolean(inflight && currentRunScopeConnId === scope);
  const activeMatchesScope = activeAiConversation()?.connectionId === scope;
  const retryMatchesScope =
    Boolean(lastRequestPayload) &&
    ((lastRequestPayload?.connectionId || AI_GLOBAL_CONNECTION_ID) === scope || activeMatchesScope);

  if (inflightMatchesScope) {
    activeViewGeneration++;
    clearPendingStreamBuffers();
    if (aiStreaming()) stopAiTurn();
    aiStreamSteps.set([]);
    aiThinkingActive.set(false);
    aiPendingApproval.set(null);
  }
  if (inflightMatchesScope || activeMatchesScope) {
    activeAiConversation.set(null);
    aiStepLimit.set(null);
    aiError.set(null);
    aiCanRetry.set(false);
  }
  if (inflightMatchesScope || retryMatchesScope) {
    lastRequestPayload = null;
    lastTurnConvId = null;
    lastTurnSavedUserMessage = false;
    aiCanRetry.set(false);
  }

  // Wait for any cancelled native run in this same scope to finish flushing before clearing disk files.
  if (inflightMatchesScope && inflight) {
    try {
      await inflight;
    } catch {
      // Ignore settle errors from the cancelled turn.
    }
  }
  try {
    nativeApi.clearAiConversations(scope);
    refreshAiConversations(getEffectiveAiScope().connectionId);
  } catch (err) {
    aiError.set(err instanceof Error ? err.message : String(err));
  }
}

export function addAiMention(mention: AiDraftMention): void {
  aiMentions.update((list) => {
    // Explicitly picking Current Query replaces any existing query attachment (even from another connection).
    if (mention.kind === "query") {
      const withoutQuery = list.filter((m) => m.kind !== "query");
      return [...withoutQuery, mention];
    }
    const idx = list.findIndex((m) => m.kind === mention.kind && m.label === mention.label);
    if (idx >= 0) {
      const next = [...list];
      next[idx] = mention;
      return next;
    }
    return [...list, mention];
  });
}

/** Drops table/view/query chips whose bound database scope no longer matches `scope`. */
export function pruneMismatchedCatalogMentions(scope: AiScope): void {
  aiMentions.update((list) => {
    const filtered = list.filter((m) => {
      if (m.kind !== "table" && m.kind !== "view" && m.kind !== "query") return true;
      if (m.sourceConnectionId === undefined) return true;
      return (
        (m.sourceConnectionId ?? null) === scope.realConnectionId &&
        (m.sourceDatabase ?? null) === (scope.database ?? null) &&
        (m.sourceSchema ?? null) === (scope.schema ?? null)
      );
    });
    return filtered.length === list.length ? list : filtered;
  });
}

export function removeAiMention(kind: string, label: string): void {
  aiMentions.update((list) => list.filter((m) => !(m.kind === kind && m.label === label)));
}

export function stopAiTurn(): void {
  if (currentRunId) {
    try {
      nativeApi.cancelAiTurn(currentRunId);
    } catch {
      // Ignore cancel errors if run already finished.
    }
  }
  const pending = aiPendingApproval();
  if (pending) {
    try {
      nativeApi.resolveAiApproval(pending.approvalId, false);
    } catch {
      // Ignore.
    }
    aiPendingApproval.set(null);
  }
}

export function respondToAiApproval(approved: boolean): void {
  const pending = aiPendingApproval();
  if (!pending) return;
  aiPendingApproval.set(null);
  try {
    nativeApi.resolveAiApproval(pending.approvalId, approved);
  } catch (err) {
    aiError.set(err instanceof Error ? err.message : String(err));
  }
}

async function executeTurnRequest(req: AiTurnRequest): Promise<void> {
  const profile = getActiveAiProfile();
  if (!profile) {
    aiError.set(t("ai.no_profile_error"));
    aiCanRetry.set(false);
    return;
  }

  // Prompt Master Password unlock upfront if vault is locked and profile relies on a saved API key.
  refreshVaultStatus();
  if (vaultStatus().locked && profile.hasApiKey) {
    masterUnlockPrompt.set({
      error: null,
      parentWindowId: resolveActiveParentWindowId(),
      onUnlocked: () => {
        void executeTurnRequest(req);
      },
    });
    return;
  }

  const effectiveReq: AiTurnRequest = {
    ...req,
    profileId: req.profileId ?? profile.id,
    modelOverride: req.modelOverride ?? (getActiveAiModel() || null),
  };

  const myGen = ++activeViewGeneration;
  const runScopeConnId = effectiveReq.connectionId || AI_GLOBAL_CONNECTION_ID;

  lastRequestPayload = effectiveReq;
  lastTurnConvId = effectiveReq.conversationId ?? null;
  lastTurnSavedUserMessage = Boolean(effectiveReq.continueTurn);
  aiError.set(null);
  aiCanRetry.set(false);
  aiStepLimit.set(null);
  aiPendingApproval.set(null);
  clearPendingStreamBuffers();
  aiStreamSteps.set([]);
  aiThinkingActive.set(false);

  // Optimistically show user message in active conversation immediately.
  if (!effectiveReq.continueTurn) {
    const optimisticUser: AiChatMessage = {
      id: `local-${Date.now()}`,
      role: "user",
      content: effectiveReq.prompt,
      steps: [],
      mentions: effectiveReq.mentions.map((m) => m.label),
      createdAt: new Date().toISOString(),
    };
    const existing = activeAiConversation();
    if (effectiveReq.conversationId && existing && existing.id === effectiveReq.conversationId) {
      activeAiConversation.set({
        ...existing,
        messages: [...existing.messages, optimisticUser],
      });
    } else {
      activeAiConversation.set({
        id: effectiveReq.conversationId ?? `pending-${Date.now()}`,
        title: effectiveReq.prompt.slice(0, 48) || t("ai.new_chat"),
        connectionId: runScopeConnId,
        database: effectiveReq.database ?? null,
        schema: effectiveReq.schema ?? null,
        mode: effectiveReq.mode,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messages: [optimisticUser],
      });
    }
  }

  const runId = `ai-run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  currentRunId = runId;
  currentRunScopeConnId = runScopeConnId;
  currentRunConvId = effectiveReq.conversationId ?? null;
  aiStreaming.set(true);

  let finalConvId = effectiveReq.conversationId ?? null;
  let saveFailed = false;

  const isOwner = () => myGen === activeViewGeneration;

  const handleEvent = (ev: AiStreamEvent) => {
    if (ev.type === "conversationStarted") {
      finalConvId = ev.conversationId;
      currentRunConvId = ev.conversationId;
      lastTurnConvId = ev.conversationId;
      lastTurnSavedUserMessage = true;
      if (isOwner()) {
        activeAiConversation.update((cur) =>
          cur ? { ...cur, id: ev.conversationId, title: ev.title } : cur,
        );
      }
      return;
    }
    if (ev.type === "done") {
      finalConvId = ev.conversationId;
      currentRunConvId = ev.conversationId;
      lastTurnConvId = ev.conversationId;
      if (isOwner()) {
        aiThinkingActive.set(false);
        flushStreamBuffers();
      }
      return;
    }
    if (!isOwner()) return;

    switch (ev.type) {
      case "textDelta":
        // Flush any buffered reasoning before appending visible text so chronological order stays exact.
        if (pendingReasoningBuf) flushStreamBuffers();
        if (aiThinkingActive()) aiThinkingActive.set(false);
        pendingTextBuf += ev.delta;
        scheduleStreamFlush();
        break;
      case "reasoningDelta":
        // Flush any buffered visible text before starting/resuming a thinking segment.
        if (pendingTextBuf) flushStreamBuffers();
        if (!aiThinkingActive()) aiThinkingActive.set(true);
        pendingReasoningBuf += ev.delta;
        scheduleStreamFlush();
        break;
      case "toolStart":
        if (!aiThinkingActive()) aiThinkingActive.set(true);
        flushStreamBuffers();
        aiStreamSteps.update((list) => [
          ...list,
          {
            type: "toolCall",
            call: {
              id: ev.callId,
              name: ev.name,
              arguments: ev.arguments,
              riskLevel: ev.riskLevel ?? null,
            },
          },
        ]);
        break;
      case "approvalRequired":
        flushStreamBuffers();
        aiPendingApproval.set({
          approvalId: ev.approvalId,
          callId: ev.callId,
          toolName: ev.toolName,
          sql: ev.sql,
          riskLevel: ev.riskLevel,
          riskReason: ev.riskReason,
          connectionId: ev.connectionId,
          database: ev.database ?? null,
        });
        break;
      case "toolResult":
        aiPendingApproval.update((cur) => (cur?.callId === ev.callId ? null : cur));
        aiStreamSteps.update((list) =>
          list.map((step) =>
            step.type === "toolCall" && step.call.id === ev.callId
              ? {
                  type: "toolCall",
                  call: {
                    ...step.call,
                    output: ev.output ?? null,
                    error: ev.error ?? null,
                    approved: ev.approved ?? null,
                  },
                }
              : step,
          ),
        );
        break;
      case "stepLimitReached":
        aiThinkingActive.set(false);
        aiStepLimit.set({
          conversationId: ev.conversationId,
          stepsUsed: ev.stepsUsed,
        });
        break;
      case "error":
        aiThinkingActive.set(false);
        flushStreamBuffers();
        aiError.set(ev.message);
        if (ev.code === "save_error") {
          saveFailed = true;
          lastRequestPayload = null;
          aiCanRetry.set(false);
        } else {
          aiCanRetry.set(true);
        }
        break;
      case "usage":
        break;
    }
  };

  const runTask = (async () => {
    try {
      await nativeApi.runAiTurn(runId, effectiveReq, handleEvent);
    } catch (err) {
      if (isOwner()) {
        flushStreamBuffers();
        if (isVaultLockedError(err)) {
          refreshVaultStatus();
          masterUnlockPrompt.set({
            error: null,
            parentWindowId: resolveActiveParentWindowId(),
            onUnlocked: () => {
              void executeTurnRequest(effectiveReq);
            },
          });
        } else {
          aiError.set(err instanceof Error ? err.message : String(err));
          aiCanRetry.set(true);
        }
      }
    } finally {
      if (isOwner()) {
        flushStreamBuffers();
      } else {
        clearPendingStreamBuffers();
      }
      if (currentRunId === runId) {
        currentRunId = null;
      }
      aiStreaming.set(false);
      aiThinkingActive.set(false);
      aiPendingApproval.set(null);

      const currentScopeConnId = getEffectiveAiScope().connectionId;
      const scopeStillMatches = currentScopeConnId === runScopeConnId;

      if (isOwner() && !saveFailed && scopeStillMatches && finalConvId && !finalConvId.startsWith("pending-")) {
        try {
          const saved = nativeApi.loadAiConversation(finalConvId);
          if (saved) {
            activeAiConversation.set(saved);
          }
        } catch (err) {
          // Fall back to retaining the in-memory answer below and surface the readback error.
          saveFailed = true;
          aiError.set(err instanceof Error ? err.message : String(err));
          aiCanRetry.set(false);
          lastRequestPayload = null;
        }
      }

      // If persistence failed after output streamed, keep the unsaved assistant answer visible
      // in the owning view so the user can still read and copy it without offering Retry.
      const streamedSteps = aiStreamSteps();
      if (isOwner() && saveFailed && streamedSteps.length > 0) {
        const unsavedAssistant: AiChatMessage = {
          id: `unsaved-${Date.now()}`,
          role: "assistant",
          content: extractVisibleTextFromSteps(streamedSteps),
          steps: streamedSteps,
          mentions: [],
          createdAt: new Date().toISOString(),
        };
        activeAiConversation.update((cur) =>
          cur ? { ...cur, messages: [...cur.messages, unsavedAssistant] } : cur,
        );
      }

      // Always refresh the currently active scope (reconciling the panel if the user switched connections mid-turn).
      refreshAiConversations(currentScopeConnId);
      aiStreamSteps.set([]);
    }
  })();

  currentRunPromise = runTask;
  try {
    await runTask;
  } finally {
    if (currentRunPromise === runTask) {
      currentRunPromise = null;
      currentRunScopeConnId = null;
      currentRunConvId = null;
    }
  }
}

export async function sendAiPrompt(explicitPrompt?: string): Promise<void> {
  if (aiStreaming()) return;
  const text = (explicitPrompt ?? aiDraftPrompt()).trim();
  if (!text) return;

  const existing = activeAiConversation();
  const bridge = getActiveQueryBridge();
  const bridgeScope = bridge?.getConnectionScope();
  const effectiveScope = getEffectiveAiScope();

  // Keep existing conversation's bound scope; for new conversations bind to unified effective scope.
  const connId = existing
    ? existing.connectionId === AI_GLOBAL_CONNECTION_ID
      ? null
      : existing.connectionId
    : effectiveScope.realConnectionId;
  const database = existing ? existing.database ?? null : effectiveScope.database;
  const schema = existing ? existing.schema ?? null : effectiveScope.schema;

  // Only forward editor SQL/error when the active query tab matches the target connection/database/schema and AI is enabled.
  const targetConn = connId ? getConnectionById(connId) : undefined;
  const bridgeMatchesTarget =
    Boolean(bridge) &&
    (bridgeScope?.connectionId || null) === connId &&
    (bridgeScope?.database || targetConn?.database || null) === database &&
    (bridgeScope?.schema || null) === schema &&
    targetConn?.aiPolicy !== "disabled";

  // Filter out stale attachments from another connection/database/schema and preserve the user-attached query SQL.
  const mentions: AiMentionInput[] = [];
  for (const m of aiMentions()) {
    if (m.kind === "query") {
      if (
        (m.sourceConnectionId ?? null) !== connId ||
        (m.sourceDatabase ?? null) !== database ||
        (m.sourceSchema ?? null) !== schema ||
        targetConn?.aiPolicy === "disabled"
      ) {
        continue;
      }
      mentions.push({ kind: m.kind, label: m.label, schema: m.schema ?? null, sql: m.sql ?? null });
    } else if (m.kind === "table" || m.kind === "view") {
      if (
        m.sourceConnectionId !== undefined &&
        ((m.sourceConnectionId ?? null) !== connId ||
          (m.sourceDatabase ?? null) !== database ||
          (m.sourceSchema ?? null) !== schema)
      ) {
        continue;
      }
      mentions.push({ kind: m.kind, label: m.label, schema: m.schema ?? null, sql: m.sql ?? null });
    } else {
      mentions.push({ kind: m.kind, label: m.label, schema: m.schema ?? null, sql: m.sql ?? null });
    }
  }

  if (explicitPrompt === undefined) {
    aiDraftPrompt.set("");
    aiMentions.set([]);
  }

  await executeTurnRequest({
    conversationId: existing && !existing.id.startsWith("pending-") ? existing.id : null,
    profileId: getActiveAiProfile()?.id ?? null,
    modelOverride: getActiveAiModel() || null,
    mode: aiMode(),
    approvalMode: aiApprovalMode(),
    prompt: text,
    mentions,
    connectionId: connId,
    database,
    schema,
    activeSql: bridgeMatchesTarget && bridge ? bridge.getSql() : null,
    lastError: bridgeMatchesTarget && bridge ? bridge.getLastError() : null,
    continueTurn: false,
  });
}

export async function continueAiAfterStepLimit(): Promise<void> {
  const limit = aiStepLimit();
  const existing = activeAiConversation();
  if (!limit || !existing || aiStreaming()) return;
  await executeTurnRequest({
    conversationId: existing.id,
    profileId: getActiveAiProfile()?.id ?? null,
    modelOverride: getActiveAiModel() || null,
    mode: aiMode(),
    approvalMode: aiApprovalMode(),
    prompt: "",
    mentions: [],
    connectionId:
      existing.connectionId === AI_GLOBAL_CONNECTION_ID ? null : existing.connectionId,
    database: existing.database ?? null,
    schema: existing.schema ?? null,
    continueTurn: true,
  });
}

export async function retryLastAiTurn(): Promise<void> {
  if (!lastRequestPayload || !aiCanRetry() || aiStreaming()) return;
  const savedConvId = activeAiConversation()?.id;
  const hasSavedConv = Boolean(savedConvId && !savedConvId.startsWith("pending-"));
  const alreadySavedUser = lastTurnSavedUserMessage && hasSavedConv;

  await executeTurnRequest({
    ...lastRequestPayload,
    conversationId: hasSavedConv ? savedConvId! : lastRequestPayload.conversationId,
    continueTurn: alreadySavedUser,
  });
}

export function triggerEditorAiAction(
  kind: "explain" | "optimize" | "fix",
  payload: {
    sql: string;
    error?: string | null;
    connectionId?: string | null;
    database?: string | null;
    schema?: string | null;
  },
): void {
  hydrateAiState();
  openAiPanel();
  if (aiStreaming()) return;

  // Keep `(connectionId, database, schema)` from a single source (explicit payload or Navigator).
  const hasExplicitConn = Boolean(payload.connectionId);
  const connId = hasExplicitConn ? payload.connectionId! : activeConnectionId() || null;
  const targetConn = connId ? getConnectionById(connId) : undefined;
  if (targetConn?.aiPolicy === "disabled") {
    aiError.set(t("ai.connection_disabled_title"));
    aiCanRetry.set(false);
    return;
  }

  const sql = payload.sql.trim();
  let prompt = "";
  if (kind === "explain") {
    prompt = t("ai.action_prompt_explain");
  } else if (kind === "optimize") {
    prompt = t("ai.action_prompt_optimize");
  } else {
    prompt = payload.error
      ? t("ai.action_prompt_fix_with_error", { error: payload.error })
      : t("ai.action_prompt_fix");
  }

  const targetConnKey = connId || AI_GLOBAL_CONNECTION_ID;
  const targetDb = hasExplicitConn
    ? payload.database || targetConn?.database || null
    : activeDatabase() || targetConn?.database || null;
  const targetSchema = hasExplicitConn
    ? payload.schema ?? null
    : activeSchema() || null;

  const existing = activeAiConversation();
  const sameScope =
    Boolean(existing) &&
    existing!.connectionId === targetConnKey &&
    (existing!.database ?? null) === targetDb &&
    (existing!.schema ?? null) === targetSchema;

  void executeTurnRequest({
    conversationId: sameScope && !existing!.id.startsWith("pending-") ? existing!.id : null,
    profileId: getActiveAiProfile()?.id ?? null,
    modelOverride: getActiveAiModel() || null,
    mode: aiMode(),
    approvalMode: aiApprovalMode(),
    prompt,
    mentions: [],
    connectionId: connId,
    database: targetDb,
    schema: targetSchema,
    activeSql: sql || null,
    lastError: payload.error ?? null,
    continueTurn: false,
  });
}

function resolveActionTargetScope(): {
  connectionId: string;
  database?: string;
  schema?: string;
} {
  const conv = activeAiConversation();
  if (conv && conv.connectionId !== AI_GLOBAL_CONNECTION_ID) {
    const conn = getConnectionById(conv.connectionId);
    return {
      connectionId: conv.connectionId,
      database: conv.database ?? conn?.database ?? undefined,
      schema: conv.schema ?? undefined,
    };
  }
  const scope = getEffectiveAiScope();
  return {
    connectionId: scope.realConnectionId || "",
    database: scope.database ?? undefined,
    schema: scope.schema ?? undefined,
  };
}

/** Applies SQL from an AI code block into the active QueryWorkbench (safe append if non-empty) or opens a new tab. */
export function applyAiSqlToQuery(sql: string): void {
  const trimmed = sql.trim();
  if (!trimmed) return;
  const bridge = getActiveQueryBridge();
  if (bridge) {
    bridge.applySql(trimmed);
    return;
  }
  const target = resolveActionTargetScope();
  openWorkspaceTab({
    id: `query:ai:${Date.now()}`,
    kind: "query",
    title: t("query.tab_title"),
    connectionId: target.connectionId,
    database: target.database,
    schema: target.schema,
    initialSql: trimmed,
    isDefaultQuery: false,
    dirty: false,
  });
}

/** Opens a new query tab bound to the conversation's connection; auto-runs ONLY if classified read-only. */
export function runAiSqlInNewTab(sql: string): void {
  const trimmed = sql.trim();
  if (!trimmed) return;
  const target = resolveActionTargetScope();
  const conn = getConnectionById(target.connectionId);
  let isReadOnly = false;
  if (conn) {
    try {
      const risk = nativeApi.classifySqlRisk(conn.dialect, trimmed);
      isReadOnly = risk.level === "read-only";
    } catch {
      isReadOnly = false;
    }
  }
  openWorkspaceTab({
    id: `query:ai-run:${Date.now()}`,
    kind: "query",
    title: t("query.tab_title"),
    connectionId: target.connectionId,
    database: target.database,
    schema: target.schema,
    initialSql: trimmed,
    autoRunReadOnly: isReadOnly,
    isDefaultQuery: false,
    dirty: false,
  });
}
