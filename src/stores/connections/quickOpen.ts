import { t } from "nsh/i18n";
import type { Dialect, ObjectKind } from "../../lib/native";
import type { IconName } from "../../components";
import {
  quickOpenEntries,
  type QuickObjectEntry,
} from "../../features/shared/command-palette/CommandPalettes";
import { OBJECT_CATEGORIES } from "../../features/shared/navigator/navigatorTypes";
import { inspectObject } from "./catalog";
import { connectToConnection } from "./session";
import {
  connections,
  getConnectionById,
  objectsByScope,
  registerQuickOpenSync,
} from "./state";
import { openDesignerTab, openTableTab } from "./tabs";

function connectionIcon(dialect: Dialect): IconName {
  if (dialect === "postgres") return "postgres";
  if (dialect === "sqlite") return "sqlite";
  if (dialect === "redis") return "redis";
  return "mysql";
}

/** Synchronizes Cmd+P quick-open items with all loaded connections and objects. */
export function syncQuickOpenEntries(): void {
  const entries: QuickObjectEntry[] = [];
  const allConns = connections();
  for (const conn of allConns) {
    entries.push({
      id: `conn:${conn.id}`,
      label: `${conn.name} (${conn.dialect})`,
      group: t("shell.sidebar_title"),
      icon: connectionIcon(conn.dialect),
      keywords: [conn.dialect, conn.host, conn.database ?? ""],
      onOpen: () => {
        void connectToConnection(conn.id);
      },
    });
  }

  const scopes = objectsByScope();
  for (const [key, list] of Object.entries(scopes)) {
    const [connId, db, sc, kind] = key.split("::") as [string, string, string, ObjectKind];
    const conn = getConnectionById(connId);
    const category = OBJECT_CATEGORIES.find((c) => c.kind === kind);
    const group = category?.label() ?? kind;
    for (const item of list) {
      const name = item.name;
      // Blank labels were the empty quick-open rows. Keep surrounding spaces
      // so " sales " does not collapse onto "sales".
      if (!name.trim()) continue;
      const args = item.identityArgs?.trim() ?? "";
      const title = args ? `${name}(${args})` : name;
      entries.push({
        id: `obj:${key}:${name}:${args}`,
        label: `${title}${conn ? ` — ${conn.name}` : ""}`,
        group,
        icon: category?.icon ?? "table",
        keywords: [conn?.name ?? "", db, sc, kind, args],
        onOpen: () => {
          if (kind === "table" || kind === "view") {
            openTableTab(connId, item.name, db || null, sc || null);
          } else {
            openDesignerTab(connId, kind, item.name, db || null, sc || null);
          }
          void inspectObject(connId, db || null, sc || null, kind, item.name, item);
        },
      });
    }
  }

  quickOpenEntries.set(entries);
}
registerQuickOpenSync(syncQuickOpenEntries);
