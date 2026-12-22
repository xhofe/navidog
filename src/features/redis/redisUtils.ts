import type { TreeItem } from "nsh/base";
import type { BadgeTone } from "../../components";
import type { RedisKeyEntry } from "../../lib/native";

export type RedisQueryMode = "contains" | "prefix" | "exact" | "regex";
export type RedisTtlFilter = "all" | "expiring" | "persistent" | "under5m" | "under1h";
export type RedisKeySort = "name-asc" | "name-desc" | "ttl-asc";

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

function hasGlobWildcard(s: string): boolean {
  return s.includes("*") || s.includes("?") || s.includes("[");
}

/** Converts a simple Redis glob pattern (`*` / `?`) into a case-insensitive RegExp for local matching. */
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const source = `^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`;
  return new RegExp(source, "i");
}

/**
 * Builds the server-side `SCAN MATCH` pattern from the user's keyword and Zedis-aligned query mode.
 * - `contains` (`All`): wraps plain keywords in `*kw*`; preserves explicit glob wildcards.
 * - `prefix`: appends `*` unless already present.
 * - `exact`: returns exact key name (caller performs O(1) direct lookup).
 * - `regex`: scans `*` and filters client-side with `RegExp`.
 */
export function buildScanMatchPattern(keyword: string, mode: RedisQueryMode): string {
  const trimmed = keyword.trim();
  if (!trimmed || trimmed === "*") return "*";
  switch (mode) {
    case "regex":
      return "*";
    case "exact":
      return trimmed;
    case "prefix":
      return hasGlobWildcard(trimmed) ? trimmed : `${trimmed}*`;
    case "contains":
      return hasGlobWildcard(trimmed) ? trimmed : `*${trimmed}*`;
  }
}

export interface KeyFilterOptions {
  keyword: string;
  mode: RedisQueryMode;
  ttlFilter: RedisTtlFilter;
  sort: RedisKeySort;
}

/**
 * Applies instant client-side keyword/regex filtering, TTL filtering, and sorting
 * over currently loaded keys (Zedis-aligned local narrowing between server scans).
 */
export function filterAndSortKeys(
  keys: RedisKeyEntry[],
  opts: KeyFilterOptions,
): { items: RedisKeyEntry[]; regexError: string | null } {
  const kw = opts.keyword.trim();
  let regex: RegExp | null = null;
  let globRe: RegExp | null = null;

  if (kw && kw !== "*") {
    if (opts.mode === "regex") {
      try {
        regex = new RegExp(kw, "i");
      } catch (err) {
        return {
          items: [],
          regexError: err instanceof Error ? err.message : String(err),
        };
      }
    } else if (opts.mode !== "exact" && hasGlobWildcard(kw)) {
      globRe = globToRegExp(kw);
    }
  }

  const kwLower = kw.toLowerCase();
  const filtered = keys.filter((entry) => {
    // TTL filter
    switch (opts.ttlFilter) {
      case "expiring":
        if (entry.ttl < 0) return false;
        break;
      case "persistent":
        if (entry.ttl >= 0) return false;
        break;
      case "under5m":
        if (entry.ttl < 0 || entry.ttl > 300) return false;
        break;
      case "under1h":
        if (entry.ttl < 0 || entry.ttl > 3600) return false;
        break;
      case "all":
        break;
    }

    // Keyword filter
    if (!kw || kw === "*") return true;
    if (regex) return regex.test(entry.key);
    if (globRe) return globRe.test(entry.key);
    if (opts.mode === "exact") return entry.key === kw;
    if (opts.mode === "prefix") return entry.key.toLowerCase().startsWith(kwLower);
    return entry.key.toLowerCase().includes(kwLower);
  });

  const sorted = [...filtered];
  switch (opts.sort) {
    case "name-asc":
      sorted.sort((a, b) => a.key.localeCompare(b.key));
      break;
    case "name-desc":
      sorted.sort((a, b) => b.key.localeCompare(a.key));
      break;
    case "ttl-asc":
      // Expiring keys (shortest TTL first), then persistent keys (`-1`) at the end.
      sorted.sort((a, b) => {
        const aVal = a.ttl < 0 ? Number.MAX_SAFE_INTEGER : a.ttl;
        const bVal = b.ttl < 0 ? Number.MAX_SAFE_INTEGER : b.ttl;
        return aVal !== bVal ? aVal - bVal : a.key.localeCompare(b.key);
      });
      break;
  }

  return { items: sorted, regexError: null };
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
 * Preserves the caller's leaf ordering so sort options apply cleanly inside each folder.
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
    for (const entry of node.leaves) {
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
