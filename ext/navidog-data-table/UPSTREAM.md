# Upstream Provenance: `navidog-data-table`

- **Upstream repository**: `https://github.com/longbridge/nsh`
- **Upstream path**: `crates/nsh-base/src/data_table/` (+ `crates/nsh-base/src/window.rs`)
- **Upstream version**: `nsh-base v0.10.0`
- **Upstream commit SHA**: `292a3489fbffc1002c8f6b70df44212d704f5316`

## Architecture & Merge Policy

All copied upstream files live in `src/data_table/` and `src/window.rs` with the smallest possible import adjustments (`nsh_base::` instead of `crate::`) and minimal extension hooks. All Navidog database spreadsheet extensions live in isolated sibling modules so future upstream pulls from `longbridge/nsh` remain trivial:

1. `src/editing.rs` — Inline cell editing state machine (Enter / double-click / direct typing, Tab / Shift+Tab / Enter commit-and-advance, Escape cancel, NULL / empty string shortcuts).
2. `src/multi_selection.rs` — Non-contiguous Cmd/Ctrl multi-selection (disjoint rows, columns, cells) + header/row-number drag range helpers layered cleanly alongside upstream `cellRangeSelectable`.
3. `src/cell_state.rs` — Database semantic cell & column state hooks (`NULL`, dirty/modified, pending insert, pending delete, PK/FK badges, multi-column sort priority badges).
4. `src/clipboard.rs` — Rectangular matrix paste parser (TSV/CSV) and multi-format copy serializers (`TSV`, `CSV`, `JSON`, dialect-quoted `INSERT INTO ... VALUES ...` SQL).

## Local Deltas in Copied Upstream Files

- `src/data_table/columns.rs`: synced with `nsh-base v0.10.0` (batched `apply_fits` single-relayout auto-fit and NaN width guard in `set_width`); replaced `crate::sort::sort_by_key` with standard `slice::sort_by_key`.
- `src/data_table/controller.rs`: synced with `nsh-base v0.10.0` (batched `auto_fit` via `apply_fits`, NaN column width fallback in `spec_of`, reactive `tab_edges` sync effect with untracked `row_count` in `tab_nav`, and per-target click streak tracking via `last_press`/`clicks_on`/`streak_clicks`). Navidog deltas: `crate::terminal` -> `nsh_base::terminal`; bound in-process `navidog_db::GridDataset` (`dataset_id`/`dataset_rev`) with O(1) cell text and staged visual flags; O(1) `FxHashMap` `cell_classes` index; native Rust inline cell editing (`start_edit`/`commit_edit`/`cancel_edit`/`set_cell_null` + inline-editing key interception); `suspend_grid_copy` gate for `mod+c`; collecting pending `auto_fit` indexes before `measure` so `self.st` is not borrowed if `lead_width` caches `digit`; and RFC 4180 CSV clipboard copy with headers (`format_selection_csv`) instead of TSV.
- `src/data_table/data.rs`: synced with `nsh-base v0.10.0` (thread-local JS object identity `RowCache` in `JsValue::from_js` for incremental row updates). Navidog delta: `write_tsv` omitted because clipboard copy uses RFC 4180 CSV.
- `src/data_table/selection.rs`: synced with `nsh-base v0.9.0` (`Nav::extend` for Shift range selection and `Nav::tab` for spreadsheet Tab/Shift+Tab boundary traversal).
- `src/data_table/parts.rs`: switched `crate::text_view::PartStyle` -> `nsh_base::text_view::PartStyle` and added `row_deleted`, `row_inserted`, `cell_null`, `cell_dirty`, `cell_editor`, and `cell_editor_input` styling parts.
- `src/data_table/view.rs`: synced with `nsh-base v0.9.0` (hit-layer `.cursor(cell_cursor)` and `Renderer::render_into` row revision hash). Navidog deltas: `crate::` -> `nsh_base::`, double-click on column resize handles (`handle(...)`) to invoke `dt.fit_column(&key)`, pure-Rust dataset row/cell state styling + `tabular_nums`, and native Rust `input()` inline cell editor in `cell_editor_overlay` above `hit_layer` (a bound `GridDataset` uses the dataset revision for `row_hash`).
- `src/data_table/mod.rs`: renamed exported component to `NavidogDataTable` (avoiding name collision with `nsh/base`'s `DataTable`), added `data_index`/`tabular_nums` column fields, `dataset_id`/`dataset_rev`/`editable` props, `CellEditCommit`/`EditingChange` events, and `start_edit`/`cancel_edit`/`set_cell_null` ref methods.

## Upgrading from Future `longbridge/nsh` Releases

1. Diff upstream `crates/nsh-base/src/data_table` (and `crates/nsh-base/src/window.rs`) between `292a3489fbffc1002c8f6b70df44212d704f5316` and the target SHA.
2. Apply the upstream patch cleanly to `src/data_table/` and `src/window.rs`.
3. Re-verify the local deltas above and run `cargo test -p navidog-data-table`.
