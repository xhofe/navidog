import { Clipboard, effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Button, CodeEditor, ErrorBanner, Tabs } from "../../../components";
import { nativeApi, type RedisStringPayload } from "../../../lib/native";
import { formatBytes } from "./redisUtils";

type ViewMode = "auto" | "plain" | "json" | "hex";

export interface RedisStringEditorProps {
  connectionId: string;
  db: number;
  keyName: string;
  payload: RedisStringPayload;
  readOnly: boolean;
  onSaved: () => void;
}

/** String value viewer/editor supporting Plain, Pretty JSON, Hex, and auto-decompressed payloads. */
export function RedisStringEditor(props: RedisStringEditorProps) {
  const mode = signal<ViewMode>("auto");
  const draft = signal("");
  const dirty = signal(false);
  const saving = signal(false);
  const error = signal<string | null>(null);
  const jsonStatus = signal<string | null>(null);

  effect(() => {
    const p = props.payload;
    const initial =
      p.detectedEncoding === "json" && p.decodedPreview ? p.decodedPreview : p.text;
    draft.set(initial);
    dirty.set(false);
    error.set(null);
    jsonStatus.set(null);
    mode.set("auto");
  });

  const isCompressed = () =>
    props.payload.detectedEncoding === "gzip" ||
    props.payload.detectedEncoding === "zlib" ||
    props.payload.detectedEncoding === "zstd";

  const canEdit = () =>
    !props.readOnly &&
    !props.payload.truncated &&
    !props.payload.isBinary &&
    !isCompressed() &&
    mode() !== "hex";

  const displayedText = () => {
    const m = mode();
    const p = props.payload;
    if (m === "hex") return p.hex;
    if (m === "auto" && isCompressed() && p.decodedPreview) return p.decodedPreview;
    if (m === "auto" && p.isBinary) return p.hex;
    return draft();
  };

  const editorLanguage = () => {
    const m = mode();
    if (m === "json") return "json";
    if (m === "auto" && (props.payload.detectedEncoding === "json" || props.payload.decodeLabel?.includes("json"))) {
      return "json";
    }
    return "plaintext";
  };

  const handleFormatJson = () => {
    try {
      const parsed = JSON.parse(draft());
      draft.set(JSON.stringify(parsed, null, 2));
      dirty.set(true);
      jsonStatus.set(t("redis.json_valid"));
      error.set(null);
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
      jsonStatus.set(null);
    }
  };

  const handleMinifyJson = () => {
    try {
      const parsed = JSON.parse(draft());
      draft.set(JSON.stringify(parsed));
      dirty.set(true);
      jsonStatus.set(t("redis.json_valid"));
      error.set(null);
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
      jsonStatus.set(null);
    }
  };

  const handleSave = async () => {
    if (!canEdit()) return;
    saving.set(true);
    error.set(null);
    try {
      await nativeApi.redisSetString(props.connectionId, props.db, props.keyName, draft(), null);
      dirty.set(false);
      props.onSaved();
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      saving.set(false);
    }
  };

  return (
    <View class="flex-1 gap-2">
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row items-center gap-2">
          <Tabs
            value={mode()}
            onChange={(v) => mode.set(v as ViewMode)}
            items={[
              { id: "auto", label: t("redis.view_auto") },
              { id: "plain", label: t("redis.view_plain") },
              { id: "json", label: "JSON" },
              { id: "hex", label: "Hex" },
            ]}
          />
          <If when={props.payload.decodeLabel}>
            {(lbl) => <Badge label={lbl()} tone="primary" />}
          </If>
          <Badge label={formatBytes(props.payload.byteLen)} tone="neutral" />
          <If when={jsonStatus()}>
            {(msg) => <Badge label={msg()} tone="success" />}
          </If>
        </View>

        <View class="flex-row items-center gap-1.5">
          <If when={canEdit()}>
            <>
              <Button
                variant="outline"
                size="xs"
                icon="braces"
                label={t("redis.format_json")}
                onPress={handleFormatJson}
              />
              <Button
                variant="ghost"
                size="xs"
                label={t("redis.minify_json")}
                onPress={handleMinifyJson}
              />
            </>
          </If>
          <Button
            variant="ghost"
            size="xs"
            icon="copy"
            label={t("common.copy")}
            onPress={() => void Clipboard.writeText(displayedText())}
          />
          <If when={canEdit()}>
            <Button
              variant="primary"
              size="xs"
              icon="save"
              busy={saving()}
              disabled={!dirty()}
              label={t("common.save")}
              onPress={() => void handleSave()}
            />
          </If>
        </View>
      </View>

      <If when={props.payload.truncated}>
        <View class="rounded-[7px] border border-warning/40 bg-warning/10 px-3 py-1.5">
          <Text class="text-xs text-warning">{t("redis.string_truncated")}</Text>
        </View>
      </If>

      <If when={isCompressed()}>
        <View class="rounded-[7px] border border-border bg-surface-subtle px-3 py-1.5">
          <Text class="text-xs text-muted-foreground">{t("redis.compressed_readonly")}</Text>
        </View>
      </If>

      <If when={error()}>
        {(msg) => <ErrorBanner message={msg()} variant="box" />}
      </If>

      <View class="min-h-0 flex-1 overflow-hidden rounded-[8px] border border-border bg-card">
        <CodeEditor
          value={displayedText()}
          language={editorLanguage()}
          readOnly={!canEdit()}
          onChange={(ev) => {
            if (!canEdit()) return;
            draft.set(ev.value);
            dirty.set(true);
            jsonStatus.set(null);
          }}
          class="flex-1"
        />
      </View>
    </View>
  );
}
