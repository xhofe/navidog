import { cleanup, computed, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  AutoScrollView,
  Badge,
  Button,
  EmptyState,
  ErrorBanner,
  TextInput,
} from "../../../components";
import { nativeApi, type RedisPubSubEvent } from "../../../lib/native";
import { getConnectionById } from "../../../stores/connections";

export interface RedisPubSubViewProps {
  connectionId: string;
}

interface PubSubLine {
  id: number;
  timestampMs: number;
  channel: string;
  pattern?: string | null;
  payload: string;
}

const MAX_MESSAGES = 500;

/** Real-time Redis Pub/Sub subscriber and publisher panel. */
export function RedisPubSubView(props: RedisPubSubViewProps) {
  const channelsInput = signal("events");
  const patternsInput = signal("");
  const streamId = signal<string | null>(null);
  const statusText = signal<string | null>(null);
  const error = signal<string | null>(null);
  const messages = signal<PubSubLine[]>([]);

  const pubChannel = signal("events");
  const pubMessage = signal("");
  const pubStatus = signal<string | null>(null);
  const publishing = signal(false);

  const conn = computed(() => getConnectionById(props.connectionId));
  const readOnly = computed(() => Boolean(conn()?.readOnly));
  let seq = 0;

  const stopStream = async () => {
    const id = streamId();
    if (!id) return;
    streamId.set(null);
    try {
      await nativeApi.redisStopPubSub(id);
    } catch {
      // Ignore stop errors if already ended.
    }
  };

  cleanup(() => {
    void stopStream();
  });

  const startStream = async () => {
    const channels = channelsInput()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const patterns = patternsInput()
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (channels.length === 0 && patterns.length === 0) {
      error.set(t("redis.pubsub_need_channel"));
      return;
    }
    await stopStream();
    error.set(null);
    statusText.set(t("redis.pubsub_subscribing"));
    const id = `pubsub:${props.connectionId}:${Date.now()}`;
    streamId.set(id);
    try {
      await nativeApi.redisStartPubSub(
        id,
        props.connectionId,
        channels,
        patterns,
        (ev: RedisPubSubEvent) => {
          if (ev.kind === "subscribed") {
            statusText.set(t("redis.pubsub_connected"));
          } else if (ev.kind === "message") {
            seq += 1;
            const line: PubSubLine = {
              id: seq,
              timestampMs: ev.timestamp_ms,
              channel: ev.channel,
              pattern: ev.pattern,
              payload: ev.payload,
            };
            messages.update((prev) => [...prev.slice(-(MAX_MESSAGES - 1)), line]);
          } else if (ev.kind === "error") {
            error.set(ev.message);
          } else if (ev.kind === "closed") {
            streamId.set(null);
            statusText.set(t("redis.stream_stopped"));
          }
        },
      );
    } catch (err) {
      streamId.set(null);
      error.set(err instanceof Error ? err.message : String(err));
      statusText.set(null);
    }
  };

  const handlePublish = async () => {
    const ch = pubChannel().trim();
    if (!ch || readOnly()) return;
    publishing.set(true);
    error.set(null);
    try {
      const receivers = await nativeApi.redisPublish(props.connectionId, ch, pubMessage());
      pubStatus.set(t("redis.published_receivers", { count: receivers }));
      pubMessage.set("");
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      publishing.set(false);
    }
  };

  return (
    <View testID="redis-pubsub" class="flex-1 bg-background">
      {/* Subscribe bar */}
      <View class="flex-row flex-wrap items-center gap-2 border-b border-hairline bg-surface-subtle px-3 py-2">
        <TextInput
          value={channelsInput()}
          onChange={(v) => channelsInput.set(v)}
          placeholder={t("redis.channels_placeholder")}
          monospace
          size="xs"
          class="w-56"
        />
        <TextInput
          value={patternsInput()}
          onChange={(v) => patternsInput.set(v)}
          placeholder={t("redis.patterns_placeholder")}
          monospace
          size="xs"
          class="w-56"
        />
        <If
          when={streamId()}
          else={
            <Button
              variant="primary"
              size="xs"
              icon="play"
              label={t("redis.subscribe")}
              onPress={() => void startStream()}
            />
          }
        >
          <Button
            variant="danger"
            size="xs"
            icon="square"
            label={t("redis.unsubscribe")}
            onPress={() => void stopStream()}
          />
        </If>
        <Button
          variant="ghost"
          size="xs"
          icon="trash"
          label={t("redis.clear")}
          onPress={() => messages.set([])}
        />
        <If when={statusText()}>
          {(s) => <Badge label={s()} tone={streamId() ? "success" : "neutral"} />}
        </If>
        <Badge label={`${messages().length}`} tone="neutral" />
      </View>

      <If when={error()}>
        {(msg) => (
          <View class="px-3 pt-2">
            <ErrorBanner message={msg()} variant="box" />
          </View>
        )}
      </If>

      {/* Live messages */}
      <AutoScrollView
        testID="redis-pubsub-scroll"
        class="min-h-0 flex-1"
        contentClass="px-4 py-3"
      >
        <If
          when={messages().length > 0}
          else={<EmptyState title={t("redis.pubsub_empty_title")} description={t("redis.pubsub_empty_desc")} />}
        >
          <View class="gap-1.5">
            <Each of={messages()} key={(msg) => String(msg.id)}>
              {(msg) => (
                <View class="flex-row items-start gap-2 rounded-[7px] border border-border bg-card px-3 py-1.5">
                  <Text class="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {new Date(msg().timestampMs).toLocaleTimeString()}
                  </Text>
                  <Badge label={msg().channel} tone="primary" />
                  <If when={msg().pattern}>
                    {(p) => <Badge label={`pat:${p()}`} tone="neutral" />}
                  </If>
                  <Text class="min-w-0 flex-1 font-mono text-xs text-foreground">{msg().payload}</Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </AutoScrollView>

      {/* Publish composer */}
      <View class="flex-row items-center gap-2 border-t border-hairline bg-surface-subtle px-3 py-2.5">
        <TextInput
          value={pubChannel()}
          onChange={(v) => pubChannel.set(v)}
          placeholder={t("redis.publish_channel")}
          monospace
          size="sm"
          disabled={readOnly()}
          class="w-48"
        />
        <TextInput
          value={pubMessage()}
          onChange={(v) => pubMessage.set(v)}
          placeholder={t("redis.publish_payload")}
          monospace
          size="sm"
          disabled={readOnly()}
          onSubmit={() => void handlePublish()}
          class="flex-1"
        />
        <Button
          variant="primary"
          size="sm"
          icon="arrow-right"
          busy={publishing()}
          disabled={readOnly()}
          label={t("redis.publish")}
          onPress={() => void handlePublish()}
        />
        <If when={pubStatus()}>
          {(s) => <Text class="text-[11px] text-muted-foreground">{s()}</Text>}
        </If>
      </View>
    </View>
  );
}
