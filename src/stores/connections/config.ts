import { Storage } from "nsh";
import { removeConnectionFromAllSessions } from "../workspaceSessions";
import {
  type ConnectionConfig,
  type ConnectionGroup,
  type Dialect,
  nativeApi,
} from "../../lib/native";
import {
  activeConnectionId,
  activeDatabase,
  activeSchema,
  connectedStatus,
  connections,
  dropConnectionCaches,
  getConnectionById,
  groups,
  RECENT_CONNECTIONS_STORAGE_KEY,
  recentConnections,
  refreshVaultStatus,
  setActiveConnectionId,
  snippets,
  triggerQuickOpenSync,
} from "./state";

export function createDefaultConnection(dialect: Dialect = "postgres"): ConnectionConfig {
  const port =
    dialect === "mysql" || dialect === "mariadb"
      ? 3306
      : dialect === "postgres"
        ? 5432
        : dialect === "redis"
          ? 6379
          : 0;
  return {
    id: "",
    name: "",
    dialect,
    groupId: null,
    color: null,
    host: dialect === "sqlite" ? "" : "127.0.0.1",
    port,
    username:
      dialect === "postgres"
        ? "postgres"
        : dialect === "sqlite" || dialect === "redis"
          ? ""
          : "root",
    database: dialect === "postgres" ? "postgres" : dialect === "redis" ? "0" : null,
    sqlitePath: dialect === "sqlite" ? ":memory:" : null,
    savePassword: true,
    connectTimeoutSecs: 10,
    readTimeoutSecs: 30,
    charset: dialect === "mysql" || dialect === "mariadb" ? "utf8mb4" : null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable" },
    ssh: {
      enabled: false,
      host: "",
      port: 22,
      username: "",
      authMethod: "password",
      privateKeyPath: null,
      saveSecret: false,
    },
    redis: {
      mode: "standalone",
      db: 0,
      sentinelMasterName: null,
      nodes: [],
      keySeparator: ":",
    },
    notes: null,
    aiPolicy: "full",
    aiRules: null,
  };
}

export function loadConnectionStore(): void {
  try {
    const store = nativeApi.loadStore();
    groups.set(store.groups ?? []);
    connections.set(store.connections ?? []);
    snippets.set(store.snippets ?? []);
    triggerQuickOpenSync();
    refreshVaultStatus();
  } catch {
    // Graceful fallback when running in isolated headless tests.
  }
}

export function saveConnectionConfig(
  cfg: ConnectionConfig,
  dbPassword?: string | null,
  sshSecret?: string | null,
): ConnectionConfig {
  const saved = nativeApi.saveConnection(cfg, dbPassword, sshSecret);
  loadConnectionStore();
  return saved;
}

export function duplicateConnectionConfig(id: string): void {
  const existing = getConnectionById(id);
  if (!existing) return;
  const copy: ConnectionConfig = {
    ...existing,
    id: "",
    name: `${existing.name} (Copy)`,
    ssl: { ...existing.ssl },
    ssh: { ...existing.ssh },
    extraParams: { ...(existing.extraParams ?? {}) },
  };
  saveConnectionConfig(copy);
}

export function saveConnectionGroup(
  name: string,
  id = "",
  parentId?: string | null,
): void {
  const trimmed = name.trim();
  if (!trimmed) return;
  const existing = id ? groups().find((g) => g.id === id) : undefined;
  const resolvedParent = parentId !== undefined ? parentId : (existing?.parentId ?? null);
  nativeApi.saveGroup({ id, name: trimmed, parentId: resolvedParent });
  loadConnectionStore();
}

export function isGroupDescendant(candidateId: string, ancestorId: string): boolean {
  const all = groups();
  let cur: string | null | undefined = candidateId;
  const seen = new Set<string>();
  while (cur) {
    if (cur === ancestorId) return true;
    if (seen.has(cur)) break;
    seen.add(cur);
    cur = all.find((g) => g.id === cur)?.parentId ?? null;
  }
  return false;
}

export function groupPathLabel(groupId: string): string {
  const all = groups();
  const parts: string[] = [];
  let cur: string | null | undefined = groupId;
  const seen = new Set<string>();
  while (cur) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const grp = all.find((g) => g.id === cur);
    if (!grp) break;
    parts.unshift(grp.name);
    cur = grp.parentId ?? null;
  }
  return parts.join(" / ");
}

/** Moves an existing group into `parentId` (or to root when `null`), preventing cycles. */
export function moveGroupToGroup(groupId: string, parentId: string | null): boolean {
  const existing = groups().find((g) => g.id === groupId);
  if (!existing) return false;
  const current = existing.parentId ?? null;
  if (current === parentId) return false;
  if (parentId && (parentId === groupId || isGroupDescendant(parentId, groupId))) {
    return false;
  }
  nativeApi.saveGroup({ ...existing, parentId });
  loadConnectionStore();
  return true;
}

export function removeConnectionGroup(id: string): void {
  nativeApi.deleteGroup(id);
  loadConnectionStore();
}

/** Moves an existing connection into `groupId` (or ungroups it when `null`). */
export function moveConnectionToGroup(connectionId: string, groupId: string | null): boolean {
  const existing = getConnectionById(connectionId);
  if (!existing) return false;
  const current = existing.groupId ?? null;
  if (current === groupId) return false;
  saveConnectionConfig({ ...existing, groupId });
  return true;
}

export function removeConnectionConfig(id: string): void {
  try {
    nativeApi.disconnect(id);
  } catch {
    // ignore if not connected
  }
  nativeApi.deleteConnection(id);
  connectedStatus.update((m) => {
    if (!(id in m)) return m;
    const copy = { ...m };
    delete copy[id];
    return copy;
  });
  if (activeConnectionId() === id) {
    setActiveConnectionId(null);
    activeDatabase.set(null);
    activeSchema.set(null);
  }
  removeConnectionFromAllSessions(id);
  const nextRecent = recentConnections().filter((entry) => entry.id !== id);
  if (nextRecent.length !== recentConnections().length) {
    recentConnections.set(nextRecent);
    void Storage.setItem(RECENT_CONNECTIONS_STORAGE_KEY, JSON.stringify(nextRecent));
  }
  dropConnectionCaches(id);
  loadConnectionStore();
}

