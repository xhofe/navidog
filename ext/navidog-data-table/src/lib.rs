//! Custom Rust DataTable crate (`navidog-data-table`) synced from `longbridge/nsh`
//! `nsh-base v0.10.0` (`292a3489fbffc1002c8f6b70df44212d704f5316`), extended with
//! Navidog database spreadsheet capabilities. See `UPSTREAM.md` for delta tracking.

pub mod cell_state;
pub mod clipboard;
mod compat;
pub mod data_table;
pub mod editing;
pub mod multi_selection;
mod window;

use std::cell::Cell;

use nsh_core::prelude::*;

pub use data_table::{
    DataTable as NavidogDataTable, DataTableApi, DataTableClasses, DataTablePart, DataTableRows,
    DataTableStyles,
};

/// App-lifetime flag: while an editor is focused or some other view has a text
/// selection, grids must not bind `mod+c` (a pointer selection does not move
/// keyboard focus, so the grid would otherwise keep the shortcut).
pub(crate) fn suspend_grid_copy() -> Signal<bool> {
    thread_local! {
        static FLAG: Cell<Option<Signal<bool>>> = const { Cell::new(None) };
    }
    FLAG.with(|slot| {
        if let Some(flag) = slot.get() {
            return flag;
        }
        // No owner: the flag outlives the component that first touches it.
        let flag = Owner::detached().run(|| signal(false));
        slot.set(Some(flag));
        flag
    })
}

#[native_module("navidog-data-table")]
fn native(registry: &mut Registry) {
    registry
        .register::<NavidogDataTable>()
        .module::<DataGridOps>();
}

/// Stateless Rust helpers exposed to TSX for matrix clipboard ops, editing navigation,
/// and multi-column sort cycling.
#[module]
pub struct DataGridOps;

#[module]
impl DataGridOps {
    /// Parses TSV clipboard text into rectangular cell patches starting at `(anchor_row, anchor_col)`.
    pub fn parse_paste_tsv(
        text: String,
        anchor_row: u32,
        anchor_col: u32,
        col_count: u32,
        treat_null_literal: bool,
    ) -> Result<String, String> {
        let patches = clipboard::parse_tsv_paste(
            &text,
            anchor_row as usize,
            anchor_col as usize,
            col_count as usize,
            treat_null_literal,
        );
        serde_json::to_string(&patches).map_err(|e| e.to_string())
    }

    /// Formats a cell matrix as TSV.
    pub fn format_tsv(
        columns_json: String,
        rows_json: String,
        include_header: bool,
    ) -> Result<String, String> {
        let cols: Vec<String> = serde_json::from_str(&columns_json).map_err(|e| e.to_string())?;
        let rows: Vec<Vec<Option<String>>> =
            serde_json::from_str(&rows_json).map_err(|e| e.to_string())?;
        Ok(clipboard::format_tsv(&cols, &rows, include_header))
    }

    /// Formats a cell matrix as RFC 4180 CSV.
    pub fn format_csv(
        columns_json: String,
        rows_json: String,
        include_header: bool,
    ) -> Result<String, String> {
        let cols: Vec<String> = serde_json::from_str(&columns_json).map_err(|e| e.to_string())?;
        let rows: Vec<Vec<Option<String>>> =
            serde_json::from_str(&rows_json).map_err(|e| e.to_string())?;
        Ok(clipboard::format_csv(&cols, &rows, include_header))
    }

    /// Formats a cell matrix as pretty-printed JSON.
    pub fn format_json(columns_json: String, rows_json: String) -> Result<String, String> {
        let cols: Vec<String> = serde_json::from_str(&columns_json).map_err(|e| e.to_string())?;
        let rows: Vec<Vec<Option<String>>> =
            serde_json::from_str(&rows_json).map_err(|e| e.to_string())?;
        Ok(clipboard::format_json(&cols, &rows))
    }

    /// Formats a cell matrix as dialect-quoted `INSERT INTO ... VALUES ...` statements.
    pub fn format_insert_sql(
        dialect: String,
        table: String,
        columns_json: String,
        rows_json: String,
    ) -> Result<String, String> {
        let cols: Vec<String> = serde_json::from_str(&columns_json).map_err(|e| e.to_string())?;
        let rows: Vec<Vec<Option<String>>> =
            serde_json::from_str(&rows_json).map_err(|e| e.to_string())?;
        Ok(clipboard::format_insert_sql(&dialect, &table, &cols, &rows))
    }

    /// Cycles a column inside a multi-column sort priority list (`additive = Shift+Click`).
    pub fn toggle_multi_sort(
        current_json: String,
        column: String,
        additive: bool,
    ) -> Result<String, String> {
        let cur: Vec<cell_state::MultiSortIndicator> =
            serde_json::from_str(&current_json).unwrap_or_default();
        let next = cell_state::toggle_multi_sort(&cur, &column, additive);
        serde_json::to_string(&next).map_err(|e| e.to_string())
    }

    /// While `suspend` is true, grids do not bind `mod+c`, so a text selection
    /// elsewhere (or a focused code editor) keeps the copy shortcut.
    ///
    /// `cx` makes this an op. A synchronous write panics: text-selection
    /// callbacks arrive on the engine thread, which has no reactive runtime.
    pub fn set_suspend_copy(suspend: bool, cx: &mut ModuleCx) {
        let _ = cx;
        let flag = suspend_grid_copy();
        if flag.get_untracked() != suspend {
            flag.set(suspend);
        }
    }

    /// Computes the next cell coordinate after committing an inline cell edit.
    pub fn next_edit_cell(
        row: u32,
        col: u32,
        advance: String,
        row_count: u32,
        col_count: u32,
    ) -> Result<String, String> {
        let adv = match advance.as_str() {
            "nextColumn" => editing::CommitAdvance::NextColumn,
            "prevColumn" => editing::CommitAdvance::PrevColumn,
            "nextRow" => editing::CommitAdvance::NextRow,
            "prevRow" => editing::CommitAdvance::PrevRow,
            _ => editing::CommitAdvance::None,
        };
        let next = editing::next_editable_cell(
            row as usize,
            col as usize,
            adv,
            row_count as usize,
            col_count as usize,
        );
        serde_json::to_string(&next).map_err(|e| e.to_string())
    }
}
