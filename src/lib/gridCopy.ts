import { cleanup, signal } from "nsh";
import { DataGridOps } from "navidog-data-table";

let editors = 0;
let selections = 0;

function syncGridCopy(): void {
  DataGridOps.setSuspendCopy(editors > 0 || selections > 0);
}

function adjust(count: number, delta: number): number {
  return Math.max(0, count + delta);
}

/** A code editor gained or lost focus. Grids yield Cmd/Ctrl+C while any editor is focused. */
export function holdGridCopyForEditor(focused: boolean): void {
  editors = adjust(editors, focused ? 1 : -1);
  syncGridCopy();
}

function holdGridCopyForText(selected: boolean): void {
  selections = adjust(selections, selected ? 1 : -1);
  syncGridCopy();
}

/**
 * Call during render. The returned function tracks one text view's selection
 * and releases the hold if that view goes away while text is selected.
 */
export function textSelectionHold(): (text: string) => void {
  const held = signal(false);
  cleanup(() => {
    if (held()) holdGridCopyForText(false);
  });
  return (text: string) => {
    const on = text.length > 0;
    if (on === held()) return;
    held.set(on);
    holdGridCopyForText(on);
  };
}
