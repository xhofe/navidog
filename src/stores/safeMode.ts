import { signal } from "nsh";
import { t } from "nsh/i18n";
import type { ConnectionConfig, SafeMode } from "../lib/native";

export type WriteRiskLevel = "read-only" | "dml-write" | "ddl" | "destructive";

export interface SafeModePromptRequest {
  connectionId: string;
  connectionName: string;
  connectionColor?: string | null;
  isProduction: boolean;
  mode: "alert" | "safe";
  actionLabel: string;
  riskLevel: WriteRiskLevel;
  sqlPreview: string;
}

interface PendingSafeModePrompt {
  request: SafeModePromptRequest;
  resolve: (approved: boolean) => void;
}

export const activeSafeModePrompt = signal<SafeModePromptRequest | null>(null);
let pendingPrompt: PendingSafeModePrompt | null = null;

/** Returns true when a connection is locked in read-only mode. */
export function isConnectionReadOnly(conn: ConnectionConfig | null | undefined): boolean {
  return Boolean(conn?.readOnly);
}

/**
 * Resolves the effective TablePlus-style Safe Mode level for a connection.
 * Explicit `safeMode` always wins; production connections with `safeMode === "off"`
 * still default to `"confirm"` to prevent accidental unconfirmed writes.
 */
export function effectiveSafeMode(conn: ConnectionConfig | null | undefined): SafeMode {
  if (!conn) return "silent";
  const mode = conn.safeMode ?? "silent";
  if (mode !== "silent") return mode;
  if (conn.isProduction) return "alert2";
  return "silent";
}

/** Resolves the active Safe Mode dialog and delivers the user's decision. */
export function resolveSafeModePrompt(approved: boolean): void {
  const current = pendingPrompt;
  pendingPrompt = null;
  activeSafeModePrompt.set(null);
  current?.resolve(approved);
}

export interface GuardWriteOptions {
  connection: ConnectionConfig | null | undefined;
  actionLabel: string;
  sqlStatements: readonly string[];
  riskLevel?: WriteRiskLevel;
  onBlocked?: (message: string) => void;
}

/**
 * Enforces connection-level Read-Only lock and TablePlus-style Safe Mode confirmation
 * before executing write/DDL/destructive operations from the desktop UI.
 */
export async function guardWriteAction(opts: GuardWriteOptions): Promise<boolean> {
  const conn = opts.connection;
  if (!conn) return true;

  const riskLevel: WriteRiskLevel = opts.riskLevel ?? "dml-write";
  const isReadQuery = riskLevel === "read-only";

  if (conn.readOnly && !isReadQuery) {
    const msg = t("safe_mode.read_only_blocked", { name: conn.name });
    opts.onBlocked?.(msg);
    return false;
  }

  const mode = effectiveSafeMode(conn);
  if (mode === "silent") return true;
  if (isReadQuery && (mode === "alert2" || mode === "safe2")) return true;

  const promptMode: "alert" | "safe" =
    mode === "safe1" || mode === "safe2" ? "safe" : "alert";

  const sqlPreview = opts.sqlStatements
    .map((s) => s.trim())
    .filter(Boolean)
    .join(";\n");

  if (pendingPrompt) {
    resolveSafeModePrompt(false);
  }

  return new Promise<boolean>((resolve) => {
    const request: SafeModePromptRequest = {
      connectionId: conn.id,
      connectionName: conn.name,
      connectionColor: conn.color ?? null,
      isProduction: Boolean(conn.isProduction),
      mode: promptMode,
      actionLabel: opts.actionLabel,
      riskLevel,
      sqlPreview: sqlPreview || `-- ${opts.actionLabel}`,
    };
    pendingPrompt = { request, resolve };
    activeSafeModePrompt.set(request);
  });
}
