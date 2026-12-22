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
  fullKey?: string;
  entry?: RedisKeyEntry;
  keyCount: number;
}

interface PrefixBuilderNode {
  id: string;
  label: string;
  folders: Map<string, PrefixBuilderNode>;
  leaves: RedisKeyEntry[];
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
          folders: new Map(),
          leaves: [],
        };
        cur.folders.set(seg, child);
      }
      cur = child;
    }
    cur.leaves.push(entry);
  }

  const countKeys = (node: PrefixBuilderNode): number => {
    let total = node.leaves.length;
    for (const child of node.folders.values()) {
      total += countKeys(child);
    }
    return total;
  };

  const toTreeItems = (node: PrefixBuilderNode): TreeItem[] => {
    const items: TreeItem[] = [];
    const sortedFolders = Array.from(node.folders.values()).sort((a, b) =>
      a.label.localeCompare(b.label),
    );
    for (const folder of sortedFolders) {
      const total = countKeys(folder);
      metaOut.set(folder.id, { isFolder: true, keyCount: total });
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
