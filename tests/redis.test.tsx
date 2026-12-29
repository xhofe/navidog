import { test } from "nsh/test";
import { assert, openMainWorkspace } from "./helpers";
import { nativeApi } from "../src/lib/native";
import { completeRedisCommand, syntaxHintForInput } from "../src/features/shared/redis/redisCommands";
import {
  buildKeyPrefixTree,
  buildScanMatchPattern,
  collectFolderIds,
  escapeRedisGlob,
  filterAndSortKeys,
  formatTtl,
  liveRemainingTtl,
  matchRedisGlob,
  parseRedisDbIndex,
  type RedisKeyTreeMeta,
} from "../src/features/shared/redis/redisUtils";

test("Redis prefix tree, URI parsing, and New Connection Redis wizard work end-to-end", async () => {
  // Pure helpers: DB index parsing, TTL formatting, and prefix tree grouping.
  assert(parseRedisDbIndex("db12") === 12, "parseRedisDbIndex should parse db12");
  assert(parseRedisDbIndex("0") === 0, "parseRedisDbIndex should parse 0");
  assert(formatTtl(-1) === "∞", "negative TTL should render as infinity");
  assert(formatTtl(125) === "2m 5s", "125s TTL should render as 2m 5s");

  const meta = new Map<string, RedisKeyTreeMeta>();
  const tree = buildKeyPrefixTree(
    [
      { key: "user:1001:name", keyType: "string", ttl: -1 },
      { key: "user:1001:roles", keyType: "set", ttl: 60 },
      { key: "standalone_flag", keyType: "string", ttl: 30 },
    ],
    ":",
    meta,
  );
  assert(tree.length === 2, `expected 1 folder + 1 root leaf, got ${tree.length}`);
  assert(tree[0]?.id === "dir:user", `expected folder dir:user, got ${tree[0]?.id}`);
  assert(meta.get("dir:user")?.keyCount === 2, "dir:user should aggregate 2 keys");
  assert(meta.get("dir:user")?.prefix === "user", "dir:user should expose prefix");
  assert(
    meta.get("dir:user")?.descendantKeys?.length === 2,
    "dir:user should collect all descendant keys for folder delete",
  );
  const allFolders = collectFolderIds(tree);
  assert(
    allFolders.length === 2 && allFolders.includes("dir:user") && allFolders.includes("dir:user:1001"),
    `expected 2 nested folder IDs, got ${allFolders.join(",")}`,
  );

  // Zedis-aligned query modes, keyword filtering, TTL filter, and sorting.
  assert(buildScanMatchPattern("user", "contains") === "*user*", "contains mode wraps keyword");
  assert(buildScanMatchPattern("user:*", "contains") === "user:*", "explicit glob preserved");
  assert(buildScanMatchPattern("user:", "prefix") === "user:*", "prefix mode appends *");
  assert(buildScanMatchPattern("user:1", "exact") === "user:1", "exact mode returns exact key");
  assert(buildScanMatchPattern("^user:\\d+$", "regex") === "*", "regex mode scans * for client filter");

  const sampleKeys = [
    { key: "user:1001:name", keyType: "string", ttl: -1 },
    { key: "user:1002:roles", keyType: "set", ttl: 120 },
    { key: "cache:session:9", keyType: "hash", ttl: 30 },
  ];
  const byRegex = filterAndSortKeys(sampleKeys, {
    keyword: "^user:\\d+:roles$",
    mode: "regex",
    ttlFilter: "all",
    sort: "name-asc",
  });
  assert(byRegex.regexError === null && byRegex.items.length === 1, "regex filter should match 1 key");
  assert(byRegex.items[0]?.key === "user:1002:roles", "regex filter should return user:1002:roles");

  const badRegex = filterAndSortKeys(sampleKeys, {
    keyword: "[unclosed",
    mode: "regex",
    ttlFilter: "all",
    sort: "name-asc",
  });
  assert(badRegex.regexError !== null && badRegex.items.length === 0, "invalid regex returns error cleanly");

  const expiringSorted = filterAndSortKeys(sampleKeys, {
    keyword: "",
    mode: "contains",
    ttlFilter: "under5m",
    sort: "ttl-asc",
  });
  assert(
    expiringSorted.items.length === 2 && expiringSorted.items[0]?.key === "cache:session:9",
    "TTL filter + ttl-asc sort should order shortest expiring key first",
  );

  // Redis glob bracket classes, escapes, literal prefix escaping, and non-backtracking safety.
  assert(matchRedisGlob("user:[12]", "user:1") && !matchRedisGlob("user:[12]", "user:3"), "bracket class");
  assert(matchRedisGlob("user:[^0-9]", "user:a") && !matchRedisGlob("user:[^0-9]", "user:5"), "negated class");
  assert(matchRedisGlob("user:\\*", "user:*") && !matchRedisGlob("user:\\*", "user:abc"), "escaped star");
  assert(
    matchRedisGlob(`${escapeRedisGlob("tenant*:")}*`, "tenant*:k1") &&
      !matchRedisGlob(`${escapeRedisGlob("tenant*:")}*`, "tenant123:k1"),
    "escaped literal folder prefix matches only literal wildcard prefix",
  );
  // Pathological multi-star pattern must finish in <10ms (no catastrophic backtracking).
  const t0 = Date.now();
  assert(!matchRedisGlob(`${"*a".repeat(15)}b`, "a".repeat(64)), "pathological glob returns false");
  assert(Date.now() - t0 < 100, "iterative glob matcher must not backtrack exponentially");

  // Live TTL countdown without RPC polling.
  assert(liveRemainingTtl(-1, 1000, 9000) === -1, "persistent TTL stays -1");
  assert(liveRemainingTtl(60, 1000, 11500) === 50, "60s TTL after 10.5s is 50s");
  assert(liveRemainingTtl(5, 1000, 20000) === 0, "elapsed TTL clamps at 0");

  // Redis console command & subcommand completion + syntax hint.
  const hHits = completeRedisCommand("HS", 2);
  assert(
    hHits.some((m) => m.label === "HSET") && hHits.some((m) => m.label === "HSCAN"),
    "HS should complete HSET and HSCAN",
  );
  const subHits = completeRedisCommand("CONFIG G", 8);
  assert(
    subHits.length === 1 && subHits[0]?.label === "CONFIG GET" && subHits[0]?.insertText === "GET ",
    "CONFIG G should complete subcommand GET",
  );
  assert(
    syntaxHintForInput("SET user:1 hello")?.syntax.includes("KEEPTTL"),
    "syntaxHintForInput should return SET syntax signature",
  );

  // Native URI parser handles rediss:// with sentinel mode & DB index.
  const parsed = nativeApi.parseUri(
    "rediss://alice:s3cr3t@10.0.0.5:26379/4?mode=sentinel&master=mymaster",
  );
  assert(parsed.config.dialect === "redis", `expected redis dialect, got ${parsed.config.dialect}`);
  assert(parsed.config.ssl.enabled === true, "rediss:// should enable TLS");
  assert(parsed.config.redis?.mode === "sentinel", "mode query param should parse as sentinel");
  assert(parsed.config.redis?.sentinelMasterName === "mymaster", "master query param should map");
  assert(parsed.config.redis?.db === 4, "URI path /4 should set Redis db index 4");

  // UI wizard: New Connection -> Redis engine card -> Redis-specific fields.
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");
  await app.press("label:Command Palette…");
  await app.waitFor("New Connection");
  await app.press("New Connection");
  await app.waitUntil(() => app.windowIds().includes("connection-editor"));
  await app.waitFor("Redis");
  await app.press("label:Redis");
  await app.press("Next");
  await app.waitFor("Deployment Mode");
  await app.waitFor("Default DB Index");
});
