import { Text, View, createMotion, effect, keymap, reduceMotion, signal, type ImageAsset } from "nsh";
import { t } from "nsh/i18n";
import mariadb from "../../../../assets/engines/mariadb.svg";
import mysql from "../../../../assets/engines/mysql.svg";
import postgresql from "../../../../assets/engines/postgresql.svg";
import redis from "../../../../assets/engines/redis.svg";
import sqlite from "../../../../assets/engines/sqlite.svg";
import { ChoiceList, ChoiceRow, type IconName } from "../../../components";
import type { Dialect } from "../../../lib/native";
import { MOTION } from "../../../theme/motion";

export interface DialectMeta {
  value: Dialect;
  label: string;
  defaultPort: number;
  defaultUser: string;
  icon: IconName;
  logo: ImageAsset;
}

export const DIALECTS: DialectMeta[] = [
  {
    value: "postgres",
    label: "PostgreSQL",
    defaultPort: 5432,
    defaultUser: "postgres",
    icon: "postgres",
    logo: postgresql,
  },
  {
    value: "mysql",
    label: "MySQL",
    defaultPort: 3306,
    defaultUser: "root",
    icon: "mysql",
    logo: mysql,
  },
  {
    value: "mariadb",
    label: "MariaDB",
    defaultPort: 3306,
    defaultUser: "root",
    icon: "database",
    logo: mariadb,
  },
  {
    value: "sqlite",
    label: "SQLite",
    defaultPort: 0,
    defaultUser: "",
    icon: "sqlite",
    logo: sqlite,
  },
  {
    value: "redis",
    label: "Redis",
    defaultPort: 6379,
    defaultUser: "",
    icon: "redis",
    logo: redis,
  },
];

function describeEngine(engine: DialectMeta): string {
  if (engine.value === "sqlite") return t("connection.dialect_sqlite");
  const port = engine.defaultPort;
  return engine.value === "redis"
    ? t("connection.dialect_redis", { port })
    : t("connection.dialect_port", { port });
}

export interface DialectPickerStepProps {
  selected: Dialect;
  onSelect: (dialect: Dialect) => void;
  onConfirm: () => void;
}

export function DialectPickerStep(props: DialectPickerStepProps) {
  const motion = createMotion({
    enter: {
      keyframes: { opacity: [0, 1], translateY: [4, 0] },
      duration: MOTION.normalMs,
      easing: "easeOut",
    },
  });
  // Return normally presses the focused radio. Only override that behavior
  // inside the list, so Tab → Return still activates the focused footer button.
  const listFocused = signal(false);
  effect(() => keymap.bind("enter", props.onConfirm, {
    when: "notEditing",
    forFocus: listFocused(),
  }));

  return (
    <View
      class="w-full max-w-2xl grow max-h-108 self-center gap-4"
      style={reduceMotion() ? undefined : motion.style}
      onFocusIn={() => listFocused.set(true)}
      onFocusOut={() => listFocused.set(false)}
    >
      <View class="gap-1">
        <Text role="header" class="text-lg font-semibold text-foreground">
          {t("connection.select_dialect")}
        </Text>
        <Text class="text-xs text-muted-foreground">{t("connection.dialect_hint")}</Text>
      </View>
      <ChoiceList label={t("connection.select_dialect")}>
        {DIALECTS.map((engine) => (
          <ChoiceRow
            label={engine.label}
            image={engine.logo}
            description={describeEngine(engine)}
            checked={props.selected === engine.value}
            onSelect={() => props.onSelect(engine.value)}
            onConfirm={props.onConfirm}
          />
        ))}
      </ChoiceList>
    </View>
  );
}
