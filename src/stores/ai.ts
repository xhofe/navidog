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
  type AiSettingsConfig,
  type AiStreamEvent,
  type AiTestResult,
  type AiToolCallRecord,
  type AiTurnRequest,
  type SqlRiskLevel,
} from "../lib/native";
import {
  activeConnectionId,
  activeDatabase,
  activeSchema,
  getConnectionById,
  masterUnlockPrompt,
  vaultStatus,
} from "./connections";
import {
  getActiveQueryBridge,
  openAiPanel,
  openWorkspaceTab,
} from "./workspace";

export const AI_GLOBAL_CONNECTION_ID = "__global__";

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
  defaultMode: "agent",
  approvalMode: "read-auto",
  maxSchemaTables: 25,
  maxAgentSteps: 20,
});
export const aiMode = signal<AiMode>("agent");
export const aiApprovalMode = signal<AiApprovalMode>("read-auto");
export const aiConversations = signal<AiConversationSummary[]>([]);
export const activeAiConversation = signal<AiConversation | null>(null);
export const aiConversationScopeConnId = signal<string>(AI_GLOBAL_CONNECTION_ID);

export const aiStreaming = signal(false);
export const aiStreamText = signal("");
export const aiStreamReasoning = signal("");
export const aiStreamTools = signal<AiToolCallRecord[]>([]);
export const aiPendingApproval = signal<PendingAiApproval | null>(null);
export const aiStepLimit = signal<{ conversationId: string; stepsUsed: number } | null>(null);
export const aiError = signal<string | null>(null);
export const aiDraftPrompt = signal("");
export const aiMentions = signal<AiMentionInput[]>([]);

let aiHydrated = false;
let currentRunId: string | null = null;
let lastRequestPayload: AiTurnRequest | null = null;

// Plain JS streaming accumulators flushed at ~30ms cadence to avoid per-token reactive churn.
let pendingTextBuf = "";
let pendingReasoningBuf = "";
let streamFlushTimer: ReturnType<typeof setTimeout> | null = null;

function flushStreamBuffers(): void {
  if (streamFlushTimer) {
    clearTimeout(streamFlushTimer);
    streamFlushTimer = null;
  }
  if (pendingTextBuf) {
    const chunk = pendingTextBuf;
    pendingTextBuf = "";
    aiStreamText.update((cur) => cur + chunk);
  }
  if (pendingReasoningBuf) {
    const chunk = pendingReasoningBuf;
    pendingReasoningBuf = "";
    aiStreamReasoning.update((cur) => cur + chunk);
  }
}

function scheduleStreamFlush(): void {
  if (streamFlushTimer) return;
  streamFlushTimer = setTimeout(flushStreamBuffers, 32);
}

function isVaultLockedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("VAULT_LOCKED") || msg.toLowerCase().includes("vault is locked");
}

function effectiveScopeConnectionId(): string {
  return activeConnectionId() || AI_GLOBAL_CONNECTION_ID;
}

export function getActiveAiProfile(): AiProfile | null {
  const list = aiProfiles();
  if (list.length === 0) return null;
  const activeId = aiSettings().activeProfileId;
  return list.find((p) => p.id === activeId) ?? list[0] ?? null;
}

export function hydrateAiState(): void {
  if (aiHydrated) return;
  aiHydrated = true;
  refreshAiConfig();
  refreshAiConversations(effectiveScopeConnectionId());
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

export function setActiveAiProfile(profileId: string): void {
  updateAiSettings({ activeProfileId: profileId });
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
    if (!aiSettings().activeProfileId && updated.length > 0) {
      const saved = updated.find((p) => p.name === profile.name) ?? updated[updated.length - 1];
      updateAiSettings({ activeProfileId: saved.id });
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
): Promise<AiTestResult> {
  try {
    return await nativeApi.testAiProfile(profile, apiKeyOverride);
  } catch (err) {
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
  const scope = connectionId || effectiveScopeConnectionId();
  aiConversationScopeConnId.set(scope);
  try {
    const list = nativeApi.listAiConversations(scope);
    aiConversations.set(list);
    const cur = activeAiConversation();
    if (cur && cur.connectionId !== scope) {
      if (!aiStreaming()) {
        activeAiConversation.set(null);
        aiError.set(null);
        aiStepLimit.set(null);
      }
    }
  } catch {
    aiConversations.set([]);
  }
}

export function selectAiConversation(id: string): void {
  if (aiStreaming()) return;
  try {
    const loaded = nativeApi.loadAiConversation(id);
    activeAiConversation.set(loaded);
    if (loaded) {
      aiMode.set(loaded.mode);
    }
    aiError.set(null);
    aiStepLimit.set(null);
  } catch (err) {
    aiError.set(err instanceof Error ? err.message : String(err));
  }
}

export function startNewAiChat(): void {
  if (aiStreaming()) stopAiTurn();
  activeAiConversation.set(null);
  aiStreamText.set("");
  aiStreamReasoning.set("");
  aiStreamTools.set([]);
  aiPendingApproval.set(null);
  aiStepLimit.set(null);
  aiError.set(null);
}

export function deleteAiConversationItem(id: string): void {
  try {
    nativeApi.deleteAiConversation(id);
    if (activeAiConversation()?.id === id) {
      activeAiConversation.set(null);
    }
    refreshAiConversations(aiConversationScopeConnId());
  } catch (err) {
    aiError.set(err instanceof Error ? err.message : String(err));
  }
}

export function clearAiConversationsForCurrentScope(): void {
  const scope = aiConversationScopeConnId();
  try {
    nativeApi.clearAiConversations(scope);
    activeAiConversation.set(null);
    refreshAiConversations(scope);
  } catch (err) {
    aiError.set(err instanceof Error ? err.message : String(err));
  }
}

export function addAiMention(mention: AiMentionInput): void {
  aiMentions.update((list) => {
    if (list.some((m) => m.kind === mention.kind && m.label === mention.label)) {
      return list;
    }
    return [...list, mention];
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
    return;
  }

  // Prompt Master Password unlock upfront if vault is locked and profile relies on a saved API key.
  if (vaultStatus().locked && profile.hasApiKey) {
    masterUnlockPrompt.set({
      onUnlocked: () => {
        void executeTurnRequest(req);
      },
    });
    return;
  }

  lastRequestPayload = req;
  aiError.set(null);
  aiStepLimit.set(null);
  aiPendingApproval.set(null);
  pendingTextBuf = "";
  pendingReasoningBuf = "";
  aiStreamText.set("");
  aiStreamReasoning.set("");
  aiStreamTools.set([]);

  // Optimistically show user message in active conversation immediately.
  if (!req.continueTurn) {
    const optimisticUser: AiChatMessage = {
      id: `local-${Date.now()}`,
      role: "user",
      content: req.prompt,
      toolCalls: [],
      mentions: req.mentions.map((m) => m.label),
      createdAt: new Date().toISOString(),
    };
    const existing = activeAiConversation();
    if (existing) {
      activeAiConversation.set({
        ...existing,
        messages: [...existing.messages, optimisticUser],
      });
    } else {
      activeAiConversation.set({
        id: req.conversationId ?? `pending-${Date.now()}`,
        title: req.prompt.slice(0, 48) || t("ai.new_chat"),
        connectionId: req.connectionId || AI_GLOBAL_CONNECTION_ID,
        database: req.database ?? null,
        schema: req.schema ?? null,
        mode: req.mode,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messages: [optimisticUser],
      });
    }
  }

  const runId = `ai-run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  currentRunId = runId;
  aiStreaming.set(true);

  let finalConvId = req.conversationId ?? null;

  const handleEvent = (ev: AiStreamEvent) => {
    switch (ev.type) {
      case "conversationStarted":
        finalConvId = ev.conversationId;
        activeAiConversation.update((cur) =>
          cur ? { ...cur, id: ev.conversationId, title: ev.title } : cur,
        );
        break;
      case "textDelta":
        pendingTextBuf += ev.delta;
        scheduleStreamFlush();
        break;
      case "reasoningDelta":
        pendingReasoningBuf += ev.delta;
        scheduleStreamFlush();
        break;
      case "toolStart":
        flushStreamBuffers();
        aiStreamTools.update((list) => [
          ...list,
          {
            id: ev.callId,
            name: ev.name,
            arguments: ev.arguments,
            riskLevel: ev.riskLevel ?? null,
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
        aiStreamTools.update((list) =>
          list.map((tc) =>
            tc.id === ev.callId
              ? {
                  ...tc,
                  output: ev.output ?? null,
                  error: ev.error ?? null,
                  approved: ev.approved ?? null,
                }
              : tc,
          ),
        );
        break;
      case "stepLimitReached":
        aiStepLimit.set({
          conversationId: ev.conversationId,
          stepsUsed: ev.stepsUsed,
        });
        break;
      case "error":
        flushStreamBuffers();
        aiError.set(ev.message);
        break;
      case "done":
        finalConvId = ev.conversationId;
        flushStreamBuffers();
        break;
      case "usage":
        break;
    }
  };

  try {
    await nativeApi.runAiTurn(runId, req, handleEvent);
  } catch (err) {
    flushStreamBuffers();
    if (isVaultLockedError(err)) {
      masterUnlockPrompt.set({
        onUnlocked: () => {
          void executeTurnRequest(req);
        },
      });
    } else {
      aiError.set(err instanceof Error ? err.message : String(err));
    }
  } finally {
    flushStreamBuffers();
    if (currentRunId === runId) {
      currentRunId = null;
    }
    aiStreaming.set(false);
    aiPendingApproval.set(null);

    if (finalConvId && !finalConvId.startsWith("pending-")) {
      try {
        const saved = nativeApi.loadAiConversation(finalConvId);
        if (saved) activeAiConversation.set(saved);
      } catch {
        // Keep optimistic state if load fails.
      }
      refreshAiConversations(req.connectionId || AI_GLOBAL_CONNECTION_ID);
    }
    aiStreamText.set("");
    aiStreamReasoning.set("");
    aiStreamTools.set([]);
  }
}

export async function sendAiPrompt(explicitPrompt?: string): Promise<void> {
  if (aiStreaming()) return;
  const text = (explicitPrompt ?? aiDraftPrompt()).trim();
  if (!text) return;

  const existing = activeAiConversation();
  const bridge = getActiveQueryBridge();
  const bridgeScope = bridge?.getConnectionScope();

  // Keep existing conversation's bound scope; for new conversations bind to active query or sidebar connection.
  const connId = existing
    ? existing.connectionId === AI_GLOBAL_CONNECTION_ID
      ? null
      : existing.connectionId
    : bridgeScope?.connectionId || activeConnectionId() || null;
  const database = existing
    ? existing.database ?? null
    : bridgeScope?.database || activeDatabase() || null;
  const schema = existing
    ? existing.schema ?? null
    : bridgeScope?.schema || activeSchema() || null;

  const mentions = aiMentions().map((m) =>
    m.kind === "query" && !m.sql && bridge ? { ...m, sql: bridge.getSql() } : m,
  );

  if (explicitPrompt === undefined) {
    aiDraftPrompt.set("");
    aiMentions.set([]);
  }

  await executeTurnRequest({
    conversationId: existing && !existing.id.startsWith("pending-") ? existing.id : null,
    profileId: getActiveAiProfile()?.id ?? null,
    mode: aiMode(),
    approvalMode: aiApprovalMode(),
    prompt: text,
    mentions,
    connectionId: connId,
    database,
    schema,
    activeSql: bridge ? bridge.getSql() : null,
    lastError: bridge ? bridge.getLastError() : null,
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
  if (!lastRequestPayload || aiStreaming()) return;
  await executeTurnRequest({
    ...lastRequestPayload,
    conversationId: activeAiConversation()?.id ?? lastRequestPayload.conversationId,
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

  const connId = payload.connectionId || activeConnectionId() || null;
  const existing = activeAiConversation();
  const sameScope =
    existing &&
    (existing.connectionId === (connId || AI_GLOBAL_CONNECTION_ID));

  void executeTurnRequest({
    conversationId: sameScope && !existing.id.startsWith("pending-") ? existing.id : null,
    profileId: getActiveAiProfile()?.id ?? null,
    mode: aiMode(),
    approvalMode: aiApprovalMode(),
    prompt,
    mentions: [],
    connectionId: connId,
    database: payload.database ?? activeDatabase() ?? null,
    schema: payload.schema ?? activeSchema() ?? null,
    activeSql: sql || null,
    lastError: payload.error ?? null,
    continueTurn: false,
  });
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
  const conv = activeAiConversation();
  const connId =
    conv && conv.connectionId !== AI_GLOBAL_CONNECTION_ID
      ? conv.connectionId
      : activeConnectionId() || "";
  openWorkspaceTab({
    id: `query:ai:${Date.now()}`,
    kind: "query",
    title: t("query.untitled"),
    connectionId: connId,
    database: conv?.database ?? activeDatabase() ?? undefined,
    schema: conv?.schema ?? activeSchema() ?? undefined,
    initialSql: trimmed,
  });
}

/** Opens a new query tab bound to the conversation's connection; auto-runs ONLY if classified read-only. */
export function runAiSqlInNewTab(sql: string): void {
  const trimmed = sql.trim();
  if (!trimmed) return;
  const conv = activeAiConversation();
  const connId =
    conv && conv.connectionId !== AI_GLOBAL_CONNECTION_ID
      ? conv.connectionId
      : activeConnectionId() || "";
  const conn = getConnectionById(connId);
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
    title: t("query.untitled"),
    connectionId: connId,
    database: conv?.database ?? activeDatabase() ?? undefined,
    schema: conv?.schema ?? activeSchema() ?? undefined,
    initialSql: trimmed,
    autoRunReadOnly: isReadOnly,
  });
}
