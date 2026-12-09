import type { AiReasoningStep } from "./native";

export type AssistantThinkingStep = Extract<
  AiReasoningStep,
  { type: "reasoning" | "toolCall" }
>;

export type AssistantSegment =
  | { kind: "thinking"; steps: AssistantThinkingStep[] }
  | { kind: "text"; text: string };

/**
 * Groups chronological assistant steps into alternating thinking panels (consecutive reasoning +
 * tool calls) and visible text blocks. Any non-empty visible text closes the current thinking
 * panel so subsequent reasoning or tool calls open a new thinking panel in exact arrival order.
 */
export function groupAssistantSegments(
  steps: AiReasoningStep[],
  fallbackContent?: string,
): AssistantSegment[] {
  const segments: AssistantSegment[] = [];
  let hasTextStep = false;

  for (const step of steps) {
    if (step.type === "reasoning" || step.type === "toolCall") {
      const last = segments[segments.length - 1];
      if (last && last.kind === "thinking") {
        last.steps.push(step);
      } else {
        segments.push({ kind: "thinking", steps: [step] });
      }
    } else if (step.type === "text") {
      if (step.text.trim().length === 0) continue;
      hasTextStep = true;
      const last = segments[segments.length - 1];
      if (last && last.kind === "text") {
        last.text += step.text;
      } else {
        segments.push({ kind: "text", text: step.text });
      }
    }
  }

  if (!hasTextStep && fallbackContent && fallbackContent.trim().length > 0) {
    segments.push({ kind: "text", text: fallbackContent });
  }

  return segments;
}
