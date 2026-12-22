import type { TreeItem } from "nsh/base";
import type { BadgeTone } from "../../components";
import type { RedisKeyEntry } from "../../lib/native";

/** Parses `"db3"` or `"3"` into a logical Redis DB index. */
export function parseRedisDbIndex(dbName?: string | null, fallback = 0): number {
  if (!dbName) return fallback;
  const cleaned = dbName.trim().replace(/^db/i, "");
  const n = Number.parseInt(cleaned, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Formats Redis TTL seconds into a compact human-readable chip label. */
export function formatTtl(ttl: number): string {
  if (ttl < 0) return "∞";
  if (ttl < 60) return `${ttl}s`;
  if (ttl < 3600) return `${Math.floor(ttl / 60)}m ${ttl % 60}s`;
  if (ttl < 86400) return `${Math.floor(ttl / 3600)}h ${Math.floor((ttl % 3600) / 60)}m`;
  return `${Math.floor(ttl / 86400)}d ${Math.floor((ttl % 86400) / 3600)}h`;
}

/** Formats byte counts into compact B / KB / MB labels. */
export function formatBytes(bytes?: number | null): string {
  if (bytes === null || bytes === undefined) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Semantic badge tone for a Redis key type. */
export function typeBadgeTone(keyType: string): BadgeTone {
  switch (keyType.toLowerCase()) {
    case "string":
      return "primary";
    case "hash":
      return "warning";
    case "list":
      return "success";
    case "set":
      return "fk";
    case "zset":
      return "pk";
    case "stream":
      return "danger";
    default:
      return "neutral";
  }
}

export function shortTypeLabel(keyType: string): string {
  switch (keyType.toLowerCase()) {
    case "string":
      return "STR";
    case "hash":
      return "HASH";
    case "list":
      return "LIST";
    case "set":
      return "SET";
    case "zset":
      return "ZSET";
    case "stream":
      return "STREAM";
    default:
      return keyType.slice(0, 6).toUpperCase();
  }
}

export interface RedisKeyTreeMeta {
  isFolder: boolean;
  /** Full namespace prefix for folder nodes (e.g. `"user:1001"`). */
  prefix?: string;
  /** All currently loaded keys inside this folder subtree. */
  descendantKeys?: string[];
  /** All descendant folder IDs (including itself) for subtree expand/collapse. */
  subtreeFolderIds?: string[];
  fullKey?: string;
  entry?: RedisKeyEntry;
  keyCount: number;
}

interface PrefixBuilderNode {
  id: string;
  label: string;
  prefix: string;
  folders: Map<string, PrefixBuilderNode>;
  leaves: RedisKeyEntry[];
}

/** Collects every folder node ID from a tree (for Expand All / filtered auto-expand). */
export function collectFolderIds(items: TreeItem[]): string[] {
  const out: string[] = [];
  const walk = (nodes: TreeItem[]) => {
    for (const n of nodes) {
      if (n.children && n.children.length > 0) {
        out.push(n.id);
        walk(n.children);
      }
    }
  };
  walk(items);
  return out;
}

/**
 * Groups scanned Redis keys into a namespace prefix tree using `separator` (default `":"`).
 * Single-segment keys stay at the root; nested prefixes become collapsible folder nodes.
 */
export function buildKeyPrefixTree(
  keys: RedisKeyEntry[],
  separator: string,
  metaOut: Map<string, RedisKeyTreeMeta>,
): TreeItem[] {
  metaOut.clear();
  const sep = separator || ":";
  const root: PrefixBuilderNode = {
    id: "root",
    label: "",
    prefix: "",
    folders: new Map(),
    leaves: [],
  };

  for (const entry of keys) {
    const parts = entry.key.split(sep);
    if (parts.length <= 1) {
      root.leaves.push(entry);
      continue;
    }
    let cur = root;
    let prefix = "";
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i] || "(empty)";
      prefix = prefix ? `${prefix}${sep}${seg}` : seg;
      let child = cur.folders.get(seg);
      if (!child) {
        child = {
          id: `dir:${prefix}`,
          label: seg,
          prefix,
          folders: new Map(),
          leaves: [],
        };
        cur.folders.set(seg, child);
      }
      cur = child;
    }
    cur.leaves.push(entry);
  }

  const collectSubtree = (node: PrefixBuilderNode): { keys: string[]; folderIds: string[] } => {
    const collectedKeys = node.leaves.map((l) => l.key);
    const folderIds = node.id === "root" ? [] : [node.id];
    for (const child of node.folders.values()) {
      const sub = collectSubtree(child);
      collectedKeys.push(...sub.keys);
      folderIds.push(...sub.folderIds);
    }
    return { keys: collectedKeys, folderIds };
  };

  const toTreeItems = (node: PrefixBuilderNode): TreeItem[] => {
    const items: TreeItem[] = [];
    const sortedFolders = Array.from(node.folders.values()).sort((a, b) =>
      a.label.localeCompare(b.label),
    );
    for (const folder of sortedFolders) {
      const sub = collectSubtree(folder);
      metaOut.set(folder.id, {
        isFolder: true,
        prefix: folder.prefix,
        descendantKeys: sub.keys,
        subtreeFolderIds: sub.folderIds,
        keyCount: sub.keys.length,
      });
      items.push({
        id: folder.id,
        label: folder.label,
        children: toTreeItems(folder),
      });
    }
    const sortedLeaves = [...node.leaves].sort((a, b) => a.key.localeCompare(b.key));
    for (const entry of sortedLeaves) {
      const leafId = `key:${entry.key}`;
      const segments = entry.key.split(sep);
      const shortLabel = segments[segments.length - 1] || entry.key;
      metaOut.set(leafId, {
        isFolder: false,
        fullKey: entry.key,
        entry,
        keyCount: 1,
      });
      items.push({
        id: leafId,
        label: shortLabel,
      });
    }
    return items;
  };

  return toTreeItems(root);
}
