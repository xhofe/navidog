export interface RedisCommandSpec {
  name: string;
  syntax: string;
  summary: string;
  group: string;
}

/** Curated catalog of common Redis commands & subcommands for console completion and syntax hints. */
export const REDIS_COMMAND_CATALOG: readonly RedisCommandSpec[] = [
  // Connection & Server
  { name: "PING", syntax: "PING [message]", summary: "Test server connectivity", group: "connection" },
  { name: "ECHO", syntax: "ECHO message", summary: "Echo the given string", group: "connection" },
  { name: "DBSIZE", syntax: "DBSIZE", summary: "Return the number of keys in the active DB", group: "server" },
  { name: "INFO", syntax: "INFO [section ...]", summary: "Get server information and statistics", group: "server" },
  { name: "TIME", syntax: "TIME", summary: "Return the current server time", group: "server" },
  { name: "ROLE", syntax: "ROLE", summary: "Return the role of the instance in replication", group: "server" },
  { name: "LASTSAVE", syntax: "LASTSAVE", summary: "Unix timestamp of last successful save", group: "server" },
  { name: "FLUSHDB", syntax: "FLUSHDB [ASYNC|SYNC]", summary: "Remove all keys from the current DB", group: "server" },
  { name: "FLUSHALL", syntax: "FLUSHALL [ASYNC|SYNC]", summary: "Remove all keys from all DBs", group: "server" },
  { name: "CONFIG GET", syntax: "CONFIG GET parameter [parameter ...]", summary: "Get configuration parameter values", group: "server" },
  { name: "CONFIG SET", syntax: "CONFIG SET parameter value [...]", summary: "Set a configuration parameter", group: "server" },
  { name: "CLIENT LIST", syntax: "CLIENT LIST [TYPE normal|master|replica|pubsub]", summary: "List connected clients", group: "server" },
  { name: "CLIENT INFO", syntax: "CLIENT INFO", summary: "Info about the current client connection", group: "server" },
  { name: "CLIENT KILL", syntax: "CLIENT KILL [ID client-id | ADDR ip:port]", summary: "Kill a client connection", group: "server" },
  { name: "SLOWLOG GET", syntax: "SLOWLOG GET [count]", summary: "Return slow query log entries", group: "server" },
  { name: "SLOWLOG LEN", syntax: "SLOWLOG LEN", summary: "Return length of slow query log", group: "server" },
  { name: "SLOWLOG RESET", syntax: "SLOWLOG RESET", summary: "Clear the slow query log", group: "server" },
  { name: "MEMORY USAGE", syntax: "MEMORY USAGE key [SAMPLES count]", summary: "Estimate memory usage of a key", group: "server" },
  { name: "MEMORY STATS", syntax: "MEMORY STATS", summary: "Show memory usage details", group: "server" },
  { name: "MEMORY DOCTOR", syntax: "MEMORY DOCTOR", summary: "Output memory diagnostics report", group: "server" },
  { name: "ACL LIST", syntax: "ACL LIST", summary: "List active ACL rules", group: "server" },
  { name: "ACL USERS", syntax: "ACL USERS", summary: "List ACL usernames", group: "server" },
  { name: "ACL WHOAMI", syntax: "ACL WHOAMI", summary: "Return the username of the current connection", group: "server" },
  { name: "ACL LOG", syntax: "ACL LOG [count | RESET]", summary: "List or reset ACL security events", group: "server" },
  { name: "CLUSTER INFO", syntax: "CLUSTER INFO", summary: "Provide cluster state information", group: "cluster" },
  { name: "CLUSTER NODES", syntax: "CLUSTER NODES", summary: "Get cluster node topology", group: "cluster" },
  { name: "CLUSTER SLOTS", syntax: "CLUSTER SLOTS", summary: "Get cluster slot-to-node mapping", group: "cluster" },
  { name: "CLUSTER KEYSLOT", syntax: "CLUSTER KEYSLOT key", summary: "Return hash slot of a key", group: "cluster" },

  // Keys
  { name: "SCAN", syntax: "SCAN cursor [MATCH pattern] [COUNT count] [TYPE type]", summary: "Incrementally iterate keys", group: "generic" },
  { name: "KEYS", syntax: "KEYS pattern", summary: "Find all keys matching pattern (avoid in prod)", group: "generic" },
  { name: "EXISTS", syntax: "EXISTS key [key ...]", summary: "Determine if key(s) exist", group: "generic" },
  { name: "TYPE", syntax: "TYPE key", summary: "Return the data type stored at key", group: "generic" },
  { name: "TTL", syntax: "TTL key", summary: "Get remaining time to live in seconds", group: "generic" },
  { name: "PTTL", syntax: "PTTL key", summary: "Get remaining time to live in milliseconds", group: "generic" },
  { name: "EXPIRE", syntax: "EXPIRE key seconds [NX|XX|GT|LT]", summary: "Set key expiry in seconds", group: "generic" },
  { name: "PEXPIRE", syntax: "PEXPIRE key milliseconds [NX|XX|GT|LT]", summary: "Set key expiry in milliseconds", group: "generic" },
  { name: "PERSIST", syntax: "PERSIST key", summary: "Remove expiration from a key", group: "generic" },
  { name: "RENAME", syntax: "RENAME key newkey", summary: "Rename a key", group: "generic" },
  { name: "RENAMENX", syntax: "RENAMENX key newkey", summary: "Rename a key only if newkey does not exist", group: "generic" },
  { name: "COPY", syntax: "COPY source destination [DB dest-db] [REPLACE]", summary: "Copy value to another key", group: "generic" },
  { name: "DEL", syntax: "DEL key [key ...]", summary: "Delete one or more keys", group: "generic" },
  { name: "UNLINK", syntax: "UNLINK key [key ...]", summary: "Delete keys asynchronously in background", group: "generic" },
  { name: "DUMP", syntax: "DUMP key", summary: "Serialize the value stored at key", group: "generic" },
  { name: "OBJECT ENCODING", syntax: "OBJECT ENCODING key", summary: "Inspect internal encoding of a key", group: "generic" },
  { name: "OBJECT IDLETIME", syntax: "OBJECT IDLETIME key", summary: "Seconds since key was last accessed", group: "generic" },

  // Strings
  { name: "GET", syntax: "GET key", summary: "Get the string value of a key", group: "string" },
  { name: "MGET", syntax: "MGET key [key ...]", summary: "Get values of multiple keys", group: "string" },
  { name: "SET", syntax: "SET key value [NX|XX] [EX seconds|PX ms|KEEPTTL]", summary: "Set the string value of a key", group: "string" },
  { name: "MSET", syntax: "MSET key value [key value ...]", summary: "Set multiple keys atomically", group: "string" },
  { name: "SETEX", syntax: "SETEX key seconds value", summary: "Set value and expiration in seconds", group: "string" },
  { name: "SETNX", syntax: "SETNX key value", summary: "Set value only if key does not exist", group: "string" },
  { name: "GETEX", syntax: "GETEX key [EX seconds|PX ms|PERSIST]", summary: "Get value and optionally update expiry", group: "string" },
  { name: "GETRANGE", syntax: "GETRANGE key start end", summary: "Get substring of string value", group: "string" },
  { name: "STRLEN", syntax: "STRLEN key", summary: "Get byte length of string value", group: "string" },
  { name: "APPEND", syntax: "APPEND key value", summary: "Append a value to a string key", group: "string" },
  { name: "INCR", syntax: "INCR key", summary: "Increment integer value by 1", group: "string" },
  { name: "INCRBY", syntax: "INCRBY key increment", summary: "Increment integer value by amount", group: "string" },
  { name: "DECR", syntax: "DECR key", summary: "Decrement integer value by 1", group: "string" },
  { name: "DECRBY", syntax: "DECRBY key decrement", summary: "Decrement integer value by amount", group: "string" },

  // Hashes
  { name: "HGET", syntax: "HGET key field", summary: "Get the value of a hash field", group: "hash" },
  { name: "HMGET", syntax: "HMGET key field [field ...]", summary: "Get values of multiple hash fields", group: "hash" },
  { name: "HGETALL", syntax: "HGETALL key", summary: "Get all fields and values in a hash", group: "hash" },
  { name: "HSET", syntax: "HSET key field value [field value ...]", summary: "Set one or more hash fields", group: "hash" },
  { name: "HDEL", syntax: "HDEL key field [field ...]", summary: "Delete one or more hash fields", group: "hash" },
  { name: "HEXISTS", syntax: "HEXISTS key field", summary: "Determine if a hash field exists", group: "hash" },
  { name: "HLEN", syntax: "HLEN key", summary: "Get number of fields in a hash", group: "hash" },
  { name: "HKEYS", syntax: "HKEYS key", summary: "Get all field names in a hash", group: "hash" },
  { name: "HVALS", syntax: "HVALS key", summary: "Get all values in a hash", group: "hash" },
  { name: "HINCRBY", syntax: "HINCRBY key field increment", summary: "Increment integer hash field by amount", group: "hash" },
  { name: "HSCAN", syntax: "HSCAN key cursor [MATCH pattern] [COUNT count]", summary: "Incrementally iterate hash fields", group: "hash" },

  // Lists
  { name: "LPUSH", syntax: "LPUSH key element [element ...]", summary: "Prepend elements to a list", group: "list" },
  { name: "RPUSH", syntax: "RPUSH key element [element ...]", summary: "Append elements to a list", group: "list" },
  { name: "LPOP", syntax: "LPOP key [count]", summary: "Remove and get first element(s) of a list", group: "list" },
  { name: "RPOP", syntax: "RPOP key [count]", summary: "Remove and get last element(s) of a list", group: "list" },
  { name: "LRANGE", syntax: "LRANGE key start stop", summary: "Get a range of elements from a list", group: "list" },
  { name: "LLEN", syntax: "LLEN key", summary: "Get length of a list", group: "list" },
  { name: "LINDEX", syntax: "LINDEX key index", summary: "Get list element by index", group: "list" },
  { name: "LSET", syntax: "LSET key index element", summary: "Set list element at index", group: "list" },
  { name: "LREM", syntax: "LREM key count element", summary: "Remove matching elements from a list", group: "list" },
  { name: "LTRIM", syntax: "LTRIM key start stop", summary: "Trim a list to the specified range", group: "list" },

  // Sets
  { name: "SADD", syntax: "SADD key member [member ...]", summary: "Add members to a set", group: "set" },
  { name: "SREM", syntax: "SREM key member [member ...]", summary: "Remove members from a set", group: "set" },
  { name: "SMEMBERS", syntax: "SMEMBERS key", summary: "Get all members in a set", group: "set" },
  { name: "SISMEMBER", syntax: "SISMEMBER key member", summary: "Check if member belongs to a set", group: "set" },
  { name: "SCARD", syntax: "SCARD key", summary: "Get member count of a set", group: "set" },
  { name: "SSCAN", syntax: "SSCAN key cursor [MATCH pattern] [COUNT count]", summary: "Incrementally iterate set members", group: "set" },

  // Sorted Sets
  { name: "ZADD", syntax: "ZADD key [NX|XX] [GT|LT] score member [...]", summary: "Add or update scored members", group: "zset" },
  { name: "ZREM", syntax: "ZREM key member [member ...]", summary: "Remove members from a sorted set", group: "zset" },
  { name: "ZRANGE", syntax: "ZRANGE key min max [BYSCORE|BYLEX] [REV] [WITHSCORES]", summary: "Return range of members in sorted set", group: "zset" },
  { name: "ZREVRANGE", syntax: "ZREVRANGE key start stop [WITHSCORES]", summary: "Return members in descending score order", group: "zset" },
  { name: "ZSCORE", syntax: "ZSCORE key member", summary: "Get score of a member", group: "zset" },
  { name: "ZRANK", syntax: "ZRANK key member", summary: "Get 0-based ascending rank of member", group: "zset" },
  { name: "ZCARD", syntax: "ZCARD key", summary: "Get member count of a sorted set", group: "zset" },
  { name: "ZINCRBY", syntax: "ZINCRBY key increment member", summary: "Increment score of a member", group: "zset" },
  { name: "ZSCAN", syntax: "ZSCAN key cursor [MATCH pattern] [COUNT count]", summary: "Incrementally iterate sorted set entries", group: "zset" },

  // Streams
  { name: "XADD", syntax: "XADD key [*|id] field value [field value ...]", summary: "Append a new entry to a stream", group: "stream" },
  { name: "XRANGE", syntax: "XRANGE key start end [COUNT count]", summary: "Return stream entries in ID order", group: "stream" },
  { name: "XREVRANGE", syntax: "XREVRANGE key end start [COUNT count]", summary: "Return stream entries in reverse order", group: "stream" },
  { name: "XLEN", syntax: "XLEN key", summary: "Return number of entries in a stream", group: "stream" },
  { name: "XDEL", syntax: "XDEL key id [id ...]", summary: "Remove entries from a stream", group: "stream" },
  { name: "XTRIM", syntax: "XTRIM key MAXLEN|MINID [~] threshold", summary: "Trim a stream to a bounded size", group: "stream" },
  { name: "XINFO GROUPS", syntax: "XINFO GROUPS key", summary: "List consumer groups on a stream", group: "stream" },
  { name: "XGROUP CREATE", syntax: "XGROUP CREATE key group id|$ [MKSTREAM]", summary: "Create a stream consumer group", group: "stream" },

  // Pub/Sub & Scripts & JSON
  { name: "PUBLISH", syntax: "PUBLISH channel message", summary: "Post a message to a Pub/Sub channel", group: "pubsub" },
  { name: "PUBSUB CHANNELS", syntax: "PUBSUB CHANNELS [pattern]", summary: "List active Pub/Sub channels", group: "pubsub" },
  { name: "EVAL", syntax: "EVAL script numkeys [key ...] [arg ...]", summary: "Execute a Lua script server-side", group: "script" },
  { name: "JSON.GET", syntax: "JSON.GET key [path ...]", summary: "Return JSON value at path(s)", group: "json" },
  { name: "JSON.SET", syntax: "JSON.SET key path value [NX|XX]", summary: "Set JSON value at path", group: "json" },
];

export interface RedisCompletionMatch {
  label: string;
  insertText: string;
  detail: string;
}

/**
 * Computes Redis command / subcommand completions at `offset` within `text`.
 * Supports both first-token command completion (`HS` -> `HSCAN`, `HSET`) and
 * second-token subcommand completion (`CONFIG G` -> `GET`, `XINFO G` -> `GROUPS`).
 */
export function completeRedisCommand(text: string, offset: number): RedisCompletionMatch[] {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const lineStart = text.lastIndexOf("\n", Math.max(0, clamped - 1)) + 1;
  const before = text.slice(lineStart, clamped).trimStart();
  if (!before || before.startsWith("#") || before.startsWith("--")) {
    return REDIS_COMMAND_CATALOG.slice(0, 20).map((c) => ({
      label: c.name,
      insertText: `${c.name} `,
      detail: `${c.syntax} — ${c.summary}`,
    }));
  }

  const endsWithSpace = /\s$/.test(before);
  const parts = before.split(/\s+/).filter(Boolean);

  // Subcommand completion: e.g. `CONFIG ` or `CONFIG G`
  if ((parts.length === 1 && endsWithSpace) || (parts.length === 2 && !endsWithSpace)) {
    const firstUpper = parts[0]!.toUpperCase();
    const subPrefix = parts.length === 2 ? parts[1]!.toUpperCase() : "";
    const subMatches = REDIS_COMMAND_CATALOG.filter((spec) => {
      const [root, sub] = spec.name.split(" ");
      return root === firstUpper && sub !== undefined && sub.startsWith(subPrefix);
    });
    if (subMatches.length > 0) {
      return subMatches.map((spec) => {
        const sub = spec.name.split(" ")[1]!;
        return {
          label: spec.name,
          insertText: `${sub} `,
          detail: `${spec.syntax} — ${spec.summary}`,
        };
      });
    }
    return [];
  }

  // First-token command completion
  if (parts.length === 1 && !endsWithSpace) {
    const q = parts[0]!.toUpperCase();
    const prefixHits: RedisCommandSpec[] = [];
    const containsHits: RedisCommandSpec[] = [];
    for (const spec of REDIS_COMMAND_CATALOG) {
      if (spec.name.startsWith(q)) {
        prefixHits.push(spec);
      } else if (spec.name.includes(q)) {
        containsHits.push(spec);
      }
    }
    return [...prefixHits, ...containsHits].slice(0, 25).map((spec) => ({
      label: spec.name,
      insertText: `${spec.name} `,
      detail: `${spec.syntax} — ${spec.summary}`,
    }));
  }

  return [];
}

/** Returns the best matching command syntax spec for the active line in the Redis Console. */
export function syntaxHintForInput(text: string): RedisCommandSpec | null {
  const lines = text.split("\n");
  const lastLine = [...lines].reverse().find((l) => l.trim() && !l.trim().startsWith("#")) ?? "";
  const parts = lastLine.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  const first = parts[0]!.toUpperCase();
  const second = parts[1]?.toUpperCase();
  if (second) {
    const exactTwo = REDIS_COMMAND_CATALOG.find((c) => c.name === `${first} ${second}`);
    if (exactTwo) return exactTwo;
  }
  return REDIS_COMMAND_CATALOG.find((c) => c.name === first) ?? null;
}
