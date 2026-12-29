import { effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, ErrorBanner, Field, ModalDialog, Select } from "../../../components";
import { nativeApi } from "../../../lib/native";

export interface RedisNewKeyDialogProps {
  open: boolean;
  connectionId: string;
  db: number;
  initialPrefix?: string;
  onClose: () => void;
  onCreated: (key: string) => void;
}

/** Modal dialog to create a new Redis key of any of the 6 core data types. */
export function RedisNewKeyDialog(props: RedisNewKeyDialogProps) {
  const keyName = signal("");
  const keyType = signal("string");
  const ttl = signal("");
  const field = signal("field1");
  const score = signal("0");
  const value = signal("");
  const saving = signal(false);
  const error = signal<string | null>(null);

  effect(() => {
    if (!props.open) return;
    error.set(null);
    if (props.initialPrefix) {
      keyName.set(props.initialPrefix);
    }
  });

  const needsField = () => keyType() === "hash" || keyType() === "stream";
  const needsScore = () => keyType() === "zset";

  const handleCreate = async () => {
    const k = keyName().trim();
    if (!k) {
      error.set(t("redis.key_required"));
      return;
    }
    saving.set(true);
    error.set(null);
    try {
      const ttlNum = ttl().trim() ? Number.parseInt(ttl().trim(), 10) : null;
      await nativeApi.redisCreateKey(props.connectionId, {
        db: props.db,
        key: k,
        keyType: keyType(),
        ttlSecs: ttlNum !== null && Number.isFinite(ttlNum) ? ttlNum : null,
        field: needsField() ? field() : null,
        score: needsScore() ? Number(score()) || 0 : null,
        value: value(),
      });
      keyName.set("");
      value.set("");
      ttl.set("");
      props.onCreated(k);
      props.onClose();
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      saving.set(false);
    }
  };

  return (
    <ModalDialog
      open={props.open}
      onClose={props.onClose}
      title={t("redis.new_key")}
      size="md"
      footer={
        <View class="flex-1 flex-row items-center justify-end gap-2">
          <Button variant="outline" size="sm" label={t("common.cancel")} onPress={props.onClose} />
          <Button
            variant="primary"
            size="sm"
            busy={saving()}
            label={t("common.create")}
            onPress={() => void handleCreate()}
          />
        </View>
      }
    >
      <View class="gap-3">
        <Field
          label={t("redis.key_name")}
          value={keyName()}
          onChange={(v) => keyName.set(v)}
          placeholder="user:1001:profile"
          monospace
        />
        <View class="flex-row gap-3">
          <View class="flex-1 gap-1">
            <Text class="text-xs font-medium text-foreground">{t("redis.key_type")}</Text>
            <Select
              accessibilityLabel={t("redis.key_type")}
              value={keyType()}
              onChange={(v) => keyType.set(v ?? "string")}
              options={[
                { value: "string", label: "String" },
                { value: "hash", label: "Hash" },
                { value: "list", label: "List" },
                { value: "set", label: "Set" },
                { value: "zset", label: "Sorted Set (ZSet)" },
                { value: "stream", label: "Stream" },
              ]}
            />
          </View>
          <Field
            label={t("redis.ttl_seconds")}
            value={ttl()}
            onChange={(v) => ttl.set(v)}
            placeholder="-1 (no expiry)"
            monospace
            class="w-36"
          />
        </View>

        <If when={needsField()}>
          <Field
            label={t("redis.field")}
            value={field()}
            onChange={(v) => field.set(v)}
            monospace
          />
        </If>

        <If when={needsScore()}>
          <Field
            label={t("redis.score")}
            value={score()}
            onChange={(v) => score.set(v)}
            monospace
          />
        </If>

        <Field
          label={t("redis.value")}
          value={value()}
          onChange={(v) => value.set(v)}
          placeholder={keyType() === "string" ? '{"hello":"world"}' : t("redis.value")}
          monospace
        />

        <If when={error()}>
          {(msg) => <ErrorBanner message={msg()} variant="box" />}
        </If>
      </View>
    </ModalDialog>
  );
}
