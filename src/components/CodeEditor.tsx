import { cleanup, signal, split } from "nsh";
import {
  Editor as BaseEditor,
  type EditorDecoration,
  type EditorProps as BaseEditorProps,
} from "nsh/base";
import { holdGridCopyForEditor } from "../lib/gridCopy";
import { createSqlHighlighter } from "../lib/sqlHighlight";

export interface CodeEditorProps extends BaseEditorProps {}

/**
 * Styled SQL / DDL code editor wrapping `nsh/base` Editor.
 *
 * For `language="sql"`, applies deterministic synchronous SQL token decorations
 * (`highlighting={false}`) so syntax coloring never flickers or fails to attach
 * on freshly opened / empty query tabs.
 */
export function CodeEditor(props: CodeEditorProps) {
  const [own, rest] = split(props, [
    "class",
    "classes",
    "fontSize",
    "lineHeight",
    "folding",
    "decorations",
    "highlighting",
    "onChange",
  ]);

  const localText = signal(props.value === undefined ? (props.defaultValue ?? "") : "");
  const editorHeld = signal(false);
  const setEditorHeld = (focused: boolean) => {
    if (editorHeld() === focused) return;
    editorHeld.set(focused);
    holdGridCopyForEditor(focused);
  };
  cleanup(() => {
    if (editorHeld()) holdGridCopyForEditor(false);
  });
  const isSql = () => (props.language ?? "").toLowerCase() === "sql";
  const highlightSql = createSqlHighlighter();
  const isSingleLine = () => rest.maxRows === 1;

  const effectiveText = () => (props.value !== undefined ? (props.value ?? "") : localText());

  const mergedDecorations = (): EditorDecoration[] | undefined => {
    const extra = own.decorations ?? [];
    if (!isSql() || own.highlighting === false) {
      return extra.length > 0 ? extra : undefined;
    }
    const sqlTokens = highlightSql(effectiveText());
    return extra.length > 0 ? [...sqlTokens, ...extra] : sqlTokens;
  };

  return (
    <BaseEditor
      {...rest}
      folding={own.folding ?? false}
      highlighting={isSql() ? false : own.highlighting}
      decorations={mergedDecorations()}
      onChange={(ev) => {
        if (props.value === undefined) {
          localText.set(ev.value);
        }
        own.onChange?.(ev);
      }}
      onFocus={() => {
        setEditorHeld(true);
        rest.onFocus?.();
      }}
      onBlur={() => {
        setEditorHeld(false);
        rest.onBlur?.();
      }}
      fontSize={own.fontSize ?? 12}
      lineHeight={own.lineHeight ?? 19}
      class={`flex-1 bg-background ${own.class ?? ""}`}
      classes={{
        gutter: "bg-background pl-2 pr-2 text-muted-foreground/65",
        lineNumber: "text-[11px] text-muted-foreground/65",
        activeLineNumber: "text-foreground/75",
        content: isSingleLine() ? "px-1 py-0" : "pl-1.5 pr-2 py-1.5",
        activeLine: "bg-accent/25",
        selection: "bg-selection text-foreground",
        ...own.classes,
      }}
    />
  );
}
