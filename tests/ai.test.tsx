import { test } from "nsh/test";
import { assert, openMainWorkspace } from "./helpers";
import { groupAssistantSegments } from "../src/lib/aiSegments";

test("toggles right-dock AI Assistant, opens history/mention popovers, and manages multi-model profiles", async () => {
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");

  // Titlebar keeps a single right-sidebar toggle (no duplicate AI button)
  assert(
    app.layout("id:titlebar-ai-toggle") === null,
    "titlebar should not render a separate AI toggle button next to right sidebar toggle",
  );

  // Open right dock via the single right-sidebar toggle and switch to the AI tab
  await app.press("id:titlebar-right-dock-toggle");
  await app.waitFor("Details");
  await app.press("AI");
  await app.waitFor("id:ai-assistant-panel");
  await app.waitFor("Navidog AI Assistant");
  await app.waitFor("id:ai-mode-ask");
  await app.waitFor("id:ai-mode-agent");
  await app.waitFor("id:ai-prompt-input");

  // History popover opens reliably on single press
  await app.press("id:ai-history-btn");
  await app.waitFor("Conversation History");
  await app.press("id:ai-history-btn");
  await app.waitUntil(() => !app.texts().includes("Conversation History"));

  // Mention popover opens reliably on single press, dismisses on Escape, and auto-focuses search on `@`
  await app.press("id:ai-mention-btn");
  await app.waitFor("id:ai-mention-search-input");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.layout("id:ai-mention-search-input") === null);

  await app.type("id:ai-prompt-input", "@");
  await app.waitFor("id:ai-mention-search-input");
  await app.wait(60);
  await app.keyboard.press("u");
  await app.keyboard.press("s");
  assert(
    app.value("id:ai-prompt-input") === "@",
    `expected typing after '@' to stay out of prompt input, got ${JSON.stringify(app.value("id:ai-prompt-input"))}`,
  );
  assert(
    app.value("id:ai-mention-search-input") === "us",
    `expected '@' mention search input to auto-focus and receive 'us', got ${JSON.stringify(app.value("id:ai-mention-search-input"))}`,
  );
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.layout("id:ai-mention-search-input") === null);
  await app.clear("id:ai-prompt-input");

  // Switch Ask/Agent mode cleanly
  await app.press("id:ai-mode-ask");
  await app.press("id:ai-mode-agent");

  // Open Settings directly on the AI Assistant tab from the AI header gear button
  await app.press("id:ai-settings-btn");
  await app.waitUntil(() => app.windowIds().includes("settings"));
  await app.waitFor("id:settings-dialog");
  await app.waitFor("id:settings-ai-tab");
  await app.waitFor("AI PROVIDER PROFILES");
  await app.waitFor("ASSISTANT DEFAULTS & SAFETY LIMITS");

  // Open the New AI Profile form and add a second model to the same provider profile
  await app.press("id:ai-add-profile-btn");
  await app.waitFor("id:ai-profile-editor");
  await app.waitFor("New AI Profile");
  await app.waitFor("Models (1)");
  await app.type("id:ai-custom-model-input", "gpt-4.1-mini");
  await app.press("id:ai-add-model-btn");
  await app.waitFor("Models (2)");
  await app.waitFor("gpt-4.1-mini");

  await app.window("settings").pressClose();
  await app.waitUntil(() => !app.windowIds().includes("settings"));

  // Toggle right dock closed via the single right-sidebar toggle
  await app.press("id:titlebar-right-dock-toggle");
  await app.waitUntil(() => app.layout("id:ai-assistant-panel") === null);
});

test("groups interleaved AI reasoning, tool calls, and visible text in chronological order", () => {
  const segments = groupAssistantSegments([
    { type: "reasoning", text: "Plan step 1" },
    {
      type: "toolCall",
      call: { id: "c1", name: "list_tables", arguments: {}, output: "users" },
    },
    { type: "text", text: "   \n  " },
    { type: "reasoning", text: "Continue step 1" },
    { type: "text", text: "Found users table." },
    { type: "reasoning", text: "Plan step 2" },
    {
      type: "toolCall",
      call: { id: "c2", name: "describe_table", arguments: { table: "users" }, output: "id int" },
    },
    { type: "text", text: "Here is the query." },
  ]);

  assert(segments.length === 4, `expected 4 chronological segments, got ${segments.length}`);
  assert(segments[0]!.kind === "thinking" && segments[0]!.steps.length === 3, "first thinking block should merge consecutive reasoning + toolCall across whitespace-only text");
  assert(segments[1]!.kind === "text" && segments[1]!.text === "Found users table.", "second segment should be first visible text");
  assert(segments[2]!.kind === "thinking" && segments[2]!.steps.length === 2, "third segment should open a new thinking block after visible text");
  assert(segments[3]!.kind === "text" && segments[3]!.text === "Here is the query.", "fourth segment should be final visible text");

  // Fallback for messages without explicit text steps
  const fallback = groupAssistantSegments(
    [{ type: "reasoning", text: "Only thought" }],
    "Final answer",
  );
  assert(fallback.length === 2 && fallback[1]!.kind === "text" && fallback[1]!.text === "Final answer", "fallback content should append after thinking steps");
});
