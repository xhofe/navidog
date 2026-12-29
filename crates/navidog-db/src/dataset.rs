//! In-process Rust dataset store for zero-copy tabular display and staged edits.
//!
//! Loaded pages and query result sets stay in Rust memory (`Arc<RwLock<GridDataset>>`)
//! so `navidog-data-table` renders visible cells directly in O(1) without JSON
//! serialization or QuickJS per-row marshaling.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, RwLock};

use serde::Serialize;

use crate::types::{CellValue, ResultColumn, RowChange};

/// Lightweight mutation summary returned to TSX after any dataset edit.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct DatasetStats {
    pub rev: u64,
    pub row_count: usize,
    pub base_row_count: usize,
    pub pending_changes: usize,
    pub deleted_count: usize,
    pub inserted_count: usize,
    pub dirty_cell_count: usize,
}

/// On-demand single-row snapshot for the Inspector Row Details panel or Value Drawer.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct DatasetRowSnapshot {
    pub row_index: usize,
    pub values: Vec<CellValue>,
    /// Exact edit text for each cell. Integers stay decimal strings so the
    /// inspector does not round them through JavaScript numbers.
    pub texts: Vec<String>,
    pub original_values: Option<Vec<CellValue>>,
    pub dirty_columns: Vec<usize>,
    pub deleted: bool,
}

/// Lossless single-cell detail returned for Copy Cell and the Value Drawer.
/// Preserves exact integer/decimal text without JS IEEE-754 number rounding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct DatasetCellDetail {
    #[cfg_attr(feature = "nsh", prop(ts = "\"null\" | \"bool\" | \"int\" | \"uint\" | \"float\" | \"text\" | \"json\" | \"bytes\""))]
    pub kind: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "nsh", prop(skip_none))]
    pub bytes: Option<Vec<u8>>,
}

const MAX_UNDO_STEPS: usize = 100;

#[derive(Debug, Clone)]
struct DatasetUndoSnapshot {
    overrides: HashMap<(usize, usize), CellValue>,
    dirty_row_order: Vec<usize>,
    deleted_rows: HashSet<usize>,
    inserted_rows: Vec<Vec<CellValue>>,
}

/// Tabular dataset with O(1) cell reads and staged insert/update/delete overlays.
#[derive(Debug, Clone)]
pub struct GridDataset {
    columns: Vec<ResultColumn>,
    base_rows: Vec<Vec<CellValue>>,
    overrides: HashMap<(usize, usize), CellValue>,
    /// Tracks base row indices in the order they first acquired pending updates.
    dirty_row_order: Vec<usize>,
    deleted_rows: HashSet<usize>,
    inserted_rows: Vec<Vec<CellValue>>,
    undo_stack: Vec<DatasetUndoSnapshot>,
    rev: u64,
}

impl GridDataset {
    pub fn new(columns: Vec<ResultColumn>, base_rows: Vec<Vec<CellValue>>) -> Self {
        Self {
            columns,
            base_rows,
            overrides: HashMap::new(),
            dirty_row_order: Vec::new(),
            deleted_rows: HashSet::new(),
            inserted_rows: Vec::new(),
            undo_stack: Vec::new(),
            rev: 1,
        }
    }

    pub fn rev(&self) -> u64 {
        self.rev
    }

    pub fn columns(&self) -> &[ResultColumn] {
        &self.columns
    }

    pub fn base_row_count(&self) -> usize {
        self.base_rows.len()
    }

    pub fn row_count(&self) -> usize {
        self.base_rows.len() + self.inserted_rows.len()
    }

    pub fn col_count(&self) -> usize {
        self.columns.len()
    }

    pub fn is_row_deleted(&self, row: usize) -> bool {
        row < self.base_rows.len() && self.deleted_rows.contains(&row)
    }

    pub fn is_row_inserted(&self, row: usize) -> bool {
        row >= self.base_rows.len() && row < self.row_count()
    }

    pub fn is_cell_dirty(&self, row: usize, col: usize) -> bool {
        row < self.base_rows.len() && self.overrides.contains_key(&(row, col))
    }

    pub fn is_cell_binary(&self, row: usize, col: usize) -> bool {
        matches!(self.cell(row, col), Some(CellValue::Bytes(_)))
    }

    /// Returns the effective cell value at `(row, col)` (applying staged overrides/inserts).
    pub fn cell(&self, row: usize, col: usize) -> Option<&CellValue> {
        if row < self.base_rows.len() {
            if let Some(ov) = self.overrides.get(&(row, col)) {
                return Some(ov);
            }
            self.base_rows.get(row)?.get(col)
        } else {
            let ins_idx = row - self.base_rows.len();
            self.inserted_rows.get(ins_idx)?.get(col)
        }
    }

    /// Returns `(is_null, is_dirty)` in O(1) without allocating or formatting display text.
    pub fn cell_flags(&self, row: usize, col: usize) -> (bool, bool) {
        let is_dirty = self.is_cell_dirty(row, col);
        let is_null = matches!(self.cell(row, col), Some(CellValue::Null) | None);
        (is_null, is_dirty)
    }

    /// Returns display text (`Cow`), `is_null`, and `is_dirty` in O(1) for native cell rendering.
    pub fn cell_display(&self, row: usize, col: usize) -> (Cow<'_, str>, bool, bool) {
        let is_dirty = self.is_cell_dirty(row, col);
        match self.cell(row, col) {
            Some(CellValue::Null) | None => (Cow::Borrowed("NULL"), true, is_dirty),
            Some(cell) => (cell.display_cow(), false, is_dirty),
        }
    }

    /// Returns initial text placed in an inline cell editor (empty string for SQL NULL).
    pub fn cell_edit_text(&self, row: usize, col: usize) -> String {
        match self.cell(row, col) {
            Some(CellValue::Null) | None => String::new(),
            Some(cell) => cell.display_text(),
        }
    }

    /// Parses user-entered text into a typed `CellValue` preserving existing or column SQL type.
    pub fn parse_input_for(&self, row: usize, col: usize, raw: &str) -> CellValue {
        let existing = self.cell(row, col);
        let col_type = self.columns.get(col).map(|c| c.data_type.as_str());
        parse_cell_from_input(raw, existing, col_type)
    }

    /// Returns lossless cell detail (exact string representation + raw bytes for binary cells).
    pub fn cell_detail(&self, row: usize, col: usize) -> Option<DatasetCellDetail> {
        let cell = self.cell(row, col)?;
        let (kind, text, bytes) = match cell {
            CellValue::Null => ("null", "NULL".to_owned(), None),
            CellValue::Bool(v) => ("bool", if *v { "true" } else { "false" }.to_owned(), None),
            CellValue::Int(v) => ("int", v.to_string(), None),
            CellValue::Uint(v) => ("uint", v.to_string(), None),
            CellValue::Float(v) => ("float", v.to_string(), None),
            CellValue::Text(s) => ("text", s.clone(), None),
            CellValue::Json(s) => ("json", s.clone(), None),
            CellValue::Bytes(b) => ("bytes", cell.display_text(), Some(b.clone())),
        };
        Some(DatasetCellDetail {
            kind: kind.to_owned(),
            text,
            bytes,
        })
    }

    fn capture_undo_snapshot(&self) -> DatasetUndoSnapshot {
        DatasetUndoSnapshot {
            overrides: self.overrides.clone(),
            dirty_row_order: self.dirty_row_order.clone(),
            deleted_rows: self.deleted_rows.clone(),
            inserted_rows: self.inserted_rows.clone(),
        }
    }

    fn push_undo_snapshot(&mut self, snapshot: DatasetUndoSnapshot) {
        if self.undo_stack.len() >= MAX_UNDO_STEPS {
            self.undo_stack.remove(0);
        }
        self.undo_stack.push(snapshot);
    }

    /// Reverts the most recent staged mutation (cell edit, insert, delete, or paste).
    pub fn undo_change(&mut self) -> bool {
        let Some(prev) = self.undo_stack.pop() else {
            return false;
        };
        self.overrides = prev.overrides;
        self.dirty_row_order = prev.dirty_row_order;
        self.deleted_rows = prev.deleted_rows;
        self.inserted_rows = prev.inserted_rows;
        self.rev += 1;
        true
    }

    fn set_cell_value_raw(&mut self, row: usize, col: usize, value: CellValue) -> bool {
        if col >= self.columns.len() {
            return false;
        }
        if row < self.base_rows.len() {
            let orig = self.base_rows[row].get(col);
            let current = self.overrides.get(&(row, col)).or(orig);
            if current == Some(&value) {
                return false;
            }
            if orig == Some(&value) {
                self.overrides.remove(&(row, col));
                if !self.overrides.keys().any(|&(r, _)| r == row) {
                    self.dirty_row_order.retain(|&r| r != row);
                }
            } else {
                self.overrides.insert((row, col), value);
                if !self.dirty_row_order.contains(&row) {
                    self.dirty_row_order.push(row);
                }
            }
            self.rev += 1;
            return true;
        }
        let ins_idx = row - self.base_rows.len();
        if let Some(ins_row) = self.inserted_rows.get_mut(ins_idx) {
            if col >= ins_row.len() {
                ins_row.resize(self.columns.len(), CellValue::Null);
            }
            if ins_row[col] == value {
                return false;
            }
            ins_row[col] = value;
            self.rev += 1;
            return true;
        }
        false
    }

    /// Sets a typed cell value directly. Reverts base overrides when matching original value.
    pub fn set_cell_value(&mut self, row: usize, col: usize, value: CellValue) -> bool {
        let snap = self.capture_undo_snapshot();
        if self.set_cell_value_raw(row, col, value) {
            self.push_undo_snapshot(snap);
            return true;
        }
        false
    }

    fn set_cell_from_input_raw(&mut self, row: usize, col: usize, raw: &str) -> bool {
        let existing = self.cell(row, col);
        if matches!(existing, Some(CellValue::Bytes(_))) {
            return false;
        }
        let was_null = matches!(existing, None | Some(CellValue::Null));
        if was_null && raw.is_empty() {
            return false;
        }
        if !was_null && existing.is_some_and(|c| c.display_cow() == raw) {
            return false;
        }
        let parsed = self.parse_input_for(row, col, raw);
        self.set_cell_value_raw(row, col, parsed)
    }

    /// Commits raw text from an inline editor or drawer into `(row, col)`.
    /// Keeps SQL `NULL` untouched when the draft remains empty, and refuses to overwrite
    /// binary `Bytes` cells with plain text.
    pub fn set_cell_from_input(&mut self, row: usize, col: usize, raw: &str) -> bool {
        let snap = self.capture_undo_snapshot();
        if self.set_cell_from_input_raw(row, col, raw) {
            self.push_undo_snapshot(snap);
            return true;
        }
        false
    }

    /// Commits a batch of raw text cell edits as a single undo step (e.g. Replace All),
    /// avoiding O(n^2) undo snapshot cloning across large replacements.
    pub fn set_cells_from_input(&mut self, edits: &[(usize, usize, String)]) -> usize {
        if edits.is_empty() {
            return 0;
        }
        let snap = self.capture_undo_snapshot();
        let mut modified = 0usize;
        for (row, col, raw) in edits {
            if self.set_cell_from_input_raw(*row, *col, raw) {
                modified += 1;
            }
        }
        if modified > 0 {
            self.push_undo_snapshot(snap);
        }
        modified
    }

    fn add_empty_row_raw(&mut self) -> Option<usize> {
        if self.columns.is_empty() {
            return None;
        }
        let idx = self.row_count();
        self.inserted_rows
            .push(vec![CellValue::Null; self.columns.len()]);
        self.rev += 1;
        Some(idx)
    }

    /// Appends a new blank (all-NULL) pending row and returns its row index.
    pub fn add_empty_row(&mut self) -> Option<usize> {
        if self.columns.is_empty() {
            return None;
        }
        let snap = self.capture_undo_snapshot();
        let idx = self.add_empty_row_raw()?;
        self.push_undo_snapshot(snap);
        Some(idx)
    }

    /// Duplicates an existing row (including staged overrides) as a pending insert row.
    pub fn duplicate_row(&mut self, row: usize) -> Option<usize> {
        if row >= self.row_count() || self.columns.is_empty() {
            return None;
        }
        let snap = self.capture_undo_snapshot();
        let cloned: Vec<CellValue> = (0..self.columns.len())
            .map(|c| self.cell(row, c).cloned().unwrap_or(CellValue::Null))
            .collect();
        let idx = self.row_count();
        self.inserted_rows.push(cloned);
        self.push_undo_snapshot(snap);
        self.rev += 1;
        Some(idx)
    }

    /// Marks base rows for deletion (or toggles deletion when `toggle == true`) and drops
    /// selected pending inserted rows immediately.
    pub fn delete_rows(&mut self, rows: &[usize], toggle: bool) -> bool {
        let base_len = self.base_rows.len();
        let snap = self.capture_undo_snapshot();
        let mut changed = false;
        let mut ins_to_remove: BTreeSet<usize> = BTreeSet::new();

        for &r in rows {
            if r < base_len {
                if toggle {
                    if !self.deleted_rows.remove(&r) {
                        self.deleted_rows.insert(r);
                    }
                    changed = true;
                } else if self.deleted_rows.insert(r) {
                    changed = true;
                }
            } else {
                let ins_idx = r - base_len;
                if ins_idx < self.inserted_rows.len() {
                    ins_to_remove.insert(ins_idx);
                }
            }
        }

        if !ins_to_remove.is_empty() {
            for idx in ins_to_remove.into_iter().rev() {
                self.inserted_rows.remove(idx);
            }
            changed = true;
        }

        if changed {
            self.push_undo_snapshot(snap);
            self.rev += 1;
        }
        changed
    }

    /// Clears all staged edits, pending deletes, and pending inserts.
    pub fn discard_changes(&mut self) -> bool {
        if self.overrides.is_empty()
            && self.deleted_rows.is_empty()
            && self.inserted_rows.is_empty()
        {
            return false;
        }
        self.overrides.clear();
        self.dirty_row_order.clear();
        self.deleted_rows.clear();
        self.inserted_rows.clear();
        self.undo_stack.clear();
        self.rev += 1;
        true
    }

    /// Folds committed staged changes into `base_rows` and clears pending state so a
    /// subsequent refresh failure can never replay already-committed inserts/updates.
    pub fn mark_changes_applied(&mut self) -> bool {
        if self.overrides.is_empty()
            && self.deleted_rows.is_empty()
            && self.inserted_rows.is_empty()
        {
            return false;
        }
        let col_count = self.columns.len();
        for ((row, col), val) in self.overrides.drain() {
            if let Some(base_row) = self.base_rows.get_mut(row) {
                if col >= base_row.len() {
                    base_row.resize(col_count, CellValue::Null);
                }
                base_row[col] = val;
            }
        }
        self.dirty_row_order.clear();

        let mut deleted: Vec<usize> = self.deleted_rows.drain().collect();
        deleted.sort_unstable_by(|a, b| b.cmp(a));
        for row in deleted {
            if row < self.base_rows.len() {
                self.base_rows.remove(row);
            }
        }

        self.base_rows.append(&mut self.inserted_rows);
        self.undo_stack.clear();
        self.rev += 1;
        true
    }

    /// Applies a rectangular TSV matrix paste starting at `(anchor_row, anchor_col)`.
    /// `display_to_orig` maps visible display column indices to dataset column ordinals.
    pub fn apply_tsv_paste(
        &mut self,
        text: &str,
        anchor_row: usize,
        anchor_col: usize,
        display_to_orig: &[usize],
        treat_null_literal: bool,
    ) -> usize {
        if display_to_orig.is_empty() || self.columns.is_empty() {
            return 0;
        }
        let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
        let trimmed = normalized.trim_end_matches('\n');
        if trimmed.is_empty() {
            return 0;
        }

        let snap = self.capture_undo_snapshot();
        let initial_row_count = self.row_count();
        let mut modified = 0usize;
        'rows: for (r_off, line) in trimmed.split('\n').enumerate() {
            let target_row = anchor_row + r_off;
            for (c_off, raw) in line.split('\t').enumerate() {
                let display_col = anchor_col + c_off;
                let Some(&orig_col) = display_to_orig.get(display_col) else {
                    continue;
                };
                if orig_col >= self.columns.len() {
                    continue;
                }
                while target_row >= self.row_count() {
                    if self.add_empty_row_raw().is_none() {
                        break 'rows;
                    }
                }
                let val = if treat_null_literal && raw == "NULL" {
                    CellValue::Null
                } else {
                    if self.is_cell_binary(target_row, orig_col) {
                        continue;
                    }
                    self.parse_input_for(target_row, orig_col, raw)
                };
                if self.set_cell_value_raw(target_row, orig_col, val) {
                    modified += 1;
                }
            }
        }
        if modified > 0 || self.row_count() != initial_row_count {
            self.push_undo_snapshot(snap);
        }
        modified
    }

    /// Formats the selected `(rows, cols)` sub-matrix directly in Rust memory.
    ///
    /// Supports `"tsv"` (clipboard-friendly), `"tsv_export"` (file export with reversible
    /// escaping for tabs/newlines/backslashes), `"csv"`, `"json"`, and `"insert"`.
    pub fn format_selection(
        &self,
        format: &str,
        rows: &[usize],
        cols: &[usize],
        dialect: &str,
        table: &str,
    ) -> String {
        if rows.is_empty() || cols.is_empty() {
            return String::new();
        }
        let col_names: Vec<&str> = cols
            .iter()
            .map(|&c| {
                self.columns
                    .get(c)
                    .map(|col| col.name.as_str())
                    .unwrap_or("")
            })
            .collect();
        let include_header = format == "tsv_export" || rows.len() > 1 || cols.len() > 1;

        match format {
            "tsv" => {
                let mut out = String::new();
                if include_header {
                    out.push_str(&col_names.join("\t"));
                    out.push('\n');
                }
                for (i, &r) in rows.iter().enumerate() {
                    if i > 0 {
                        out.push('\n');
                    }
                    for (j, &c) in cols.iter().enumerate() {
                        if j > 0 {
                            out.push('\t');
                        }
                        let txt = self.cell_export_text(r, c);
                        if txt.contains(['\t', '\n']) {
                            out.push_str(&txt.replace(['\t', '\n'], " "));
                        } else {
                            out.push_str(&txt);
                        }
                    }
                }
                out
            }
            "tsv_export" => {
                let escape_tsv = |s: &str, out: &mut String| {
                    for ch in s.chars() {
                        match ch {
                            '\\' => out.push_str("\\\\"),
                            '\t' => out.push_str("\\t"),
                            '\n' => out.push_str("\\n"),
                            '\r' => out.push_str("\\r"),
                            _ => out.push(ch),
                        }
                    }
                };
                let mut out = String::new();
                for (j, name) in col_names.iter().enumerate() {
                    if j > 0 {
                        out.push('\t');
                    }
                    escape_tsv(name, &mut out);
                }
                out.push('\n');
                for (i, &r) in rows.iter().enumerate() {
                    if i > 0 {
                        out.push('\n');
                    }
                    for (j, &c) in cols.iter().enumerate() {
                        if j > 0 {
                            out.push('\t');
                        }
                        if let Some(cell) = self.cell(r, c)
                            && !cell.is_null()
                        {
                            escape_tsv(&cell_lossless_text(cell), &mut out);
                        }
                    }
                }
                out
            }
            "csv" => {
                let escape = |s: &str, out: &mut String| {
                    if s.contains([',', '"', '\n', '\r']) {
                        out.push('"');
                        out.push_str(&s.replace('"', "\"\""));
                        out.push('"');
                    } else {
                        out.push_str(s);
                    }
                };
                let mut out = String::new();
                if include_header {
                    for (j, name) in col_names.iter().enumerate() {
                        if j > 0 {
                            out.push(',');
                        }
                        escape(name, &mut out);
                    }
                    out.push('\n');
                }
                for (i, &r) in rows.iter().enumerate() {
                    if i > 0 {
                        out.push('\n');
                    }
                    for (j, &c) in cols.iter().enumerate() {
                        if j > 0 {
                            out.push(',');
                        }
                        if let Some(cell) = self.cell(r, c)
                            && !cell.is_null()
                        {
                            escape(&cell_lossless_text(cell), &mut out);
                        }
                    }
                }
                out
            }
            "json" => {
                let objects: Vec<serde_json::Map<String, serde_json::Value>> = rows
                    .iter()
                    .map(|&r| {
                        let mut obj = serde_json::Map::new();
                        for (&c, &name) in cols.iter().zip(col_names.iter()) {
                            let val = match self.cell(r, c) {
                                None | Some(CellValue::Null) => serde_json::Value::Null,
                                Some(cell) => {
                                    serde_json::Value::String(cell_lossless_text(cell).into_owned())
                                }
                            };
                            obj.insert(name.to_owned(), val);
                        }
                        obj
                    })
                    .collect();
                serde_json::to_string_pretty(&objects).unwrap_or_else(|_| "[]".to_owned())
            }
            "insert" => {
                let parsed_dialect = match dialect.to_ascii_lowercase().as_str() {
                    "mysql" => navidog_core::Dialect::MySql,
                    "mariadb" => navidog_core::Dialect::MariaDb,
                    "postgres" | "postgresql" => navidog_core::Dialect::Postgres,
                    _ => navidog_core::Dialect::Sqlite,
                };
                let cols_sql = col_names
                    .iter()
                    .map(|c| crate::sql_helpers::quote_ident(parsed_dialect, c))
                    .collect::<Vec<_>>()
                    .join(", ");
                let tbl_sql = crate::sql_helpers::quote_ident(parsed_dialect, table);
                let mut out = String::new();
                for (i, &r) in rows.iter().enumerate() {
                    if i > 0 {
                        out.push('\n');
                    }
                    out.push_str("INSERT INTO ");
                    out.push_str(&tbl_sql);
                    out.push_str(" (");
                    out.push_str(&cols_sql);
                    out.push_str(") VALUES (");
                    for (j, &c) in cols.iter().enumerate() {
                        if j > 0 {
                            out.push_str(", ");
                        }
                        match self.cell(r, c) {
                            None => out.push_str("NULL"),
                            Some(cell) => {
                                out.push_str(&crate::sql_helpers::format_cell_sql(
                                    parsed_dialect,
                                    cell,
                                ));
                            }
                        }
                    }
                    out.push_str(");");
                }
                out
            }
            _ => String::new(),
        }
    }

    fn cell_export_text(&self, row: usize, col: usize) -> Cow<'_, str> {
        match self.cell(row, col) {
            Some(cell) => cell_lossless_text(cell),
            None => Cow::Borrowed("NULL"),
        }
    }

    /// Counts staged SQL row operations without allocating `RowChange` maps.
    pub fn pending_change_count(&self) -> usize {
        let mut modified_rows: HashSet<usize> = HashSet::new();
        for &(r, _) in self.overrides.keys() {
            if r < self.base_rows.len() && !self.deleted_rows.contains(&r) {
                modified_rows.insert(r);
            }
        }
        self.deleted_rows.len() + modified_rows.len() + self.inserted_rows.len()
    }

    /// Builds deterministic `RowChange` operations (DELETE, UPDATE, INSERT) for SQL preview/apply.
    pub fn build_row_changes(&self) -> Vec<RowChange> {
        let pk_indices: Vec<usize> = self
            .columns
            .iter()
            .enumerate()
            .filter_map(|(i, c)| c.primary_key.then_some(i))
            .collect();
        let key_indices: Vec<usize> = if pk_indices.is_empty() {
            (0..self.columns.len()).collect()
        } else {
            pk_indices
        };

        let row_key = |row: &[CellValue]| -> BTreeMap<String, CellValue> {
            let mut map = BTreeMap::new();
            for &idx in &key_indices {
                if let (Some(col), Some(val)) = (self.columns.get(idx), row.get(idx)) {
                    map.insert(col.name.clone(), val.clone());
                }
            }
            map
        };

        let mut changes = Vec::new();

        let mut deleted_sorted: Vec<usize> = self.deleted_rows.iter().copied().collect();
        deleted_sorted.sort_unstable();
        for r_idx in deleted_sorted {
            if let Some(orig_row) = self.base_rows.get(r_idx) {
                changes.push(RowChange::Delete {
                    key: row_key(orig_row),
                });
            }
        }

        for &r_idx in &self.dirty_row_order {
            if r_idx >= self.base_rows.len() || self.deleted_rows.contains(&r_idx) {
                continue;
            }
            let Some(orig_row) = self.base_rows.get(r_idx) else {
                continue;
            };
            let mut patch = BTreeMap::new();
            for (c_idx, col) in self.columns.iter().enumerate() {
                if let Some(val) = self.overrides.get(&(r_idx, c_idx)) {
                    patch.insert(col.name.clone(), val.clone());
                }
            }
            if !patch.is_empty() {
                changes.push(RowChange::Update {
                    key: row_key(orig_row),
                    changes: patch,
                });
            }
        }

        for ins in &self.inserted_rows {
            let mut values = BTreeMap::new();
            for (c_idx, col) in self.columns.iter().enumerate() {
                if let Some(cell) = ins.get(c_idx)
                    && !cell.is_null()
                {
                    values.insert(col.name.clone(), cell.clone());
                }
            }
            changes.push(RowChange::Insert { values });
        }

        changes
    }

    /// Returns a lightweight summary of row counts and staged edits.
    pub fn stats(&self) -> DatasetStats {
        DatasetStats {
            rev: self.rev,
            row_count: self.row_count(),
            base_row_count: self.base_rows.len(),
            pending_changes: self.pending_change_count(),
            deleted_count: self.deleted_rows.len(),
            inserted_count: self.inserted_rows.len(),
            dirty_cell_count: self.overrides.len(),
        }
    }

    /// Returns a single row's typed values, original values, dirty columns, and delete status.
    pub fn row_snapshot(&self, row: usize) -> Option<DatasetRowSnapshot> {
        if row >= self.row_count() {
            return None;
        }
        let col_count = self.columns.len();
        let values: Vec<CellValue> = (0..col_count)
            .map(|c| self.cell(row, c).cloned().unwrap_or(CellValue::Null))
            .collect();
        let texts: Vec<String> = (0..col_count)
            .map(|c| self.cell_edit_text(row, c))
            .collect();
        let original_values = self.base_rows.get(row).cloned();
        let dirty_columns = if row < self.base_rows.len() {
            (0..col_count)
                .filter(|&c| self.overrides.contains_key(&(row, c)))
                .collect()
        } else {
            Vec::new()
        };
        Some(DatasetRowSnapshot {
            row_index: row,
            values,
            texts,
            original_values,
            dirty_columns,
            deleted: self.is_row_deleted(row),
        })
    }
}

/// Parses inline user input into a `CellValue` while preserving existing or SQL column type.
pub fn parse_cell_from_input(
    raw: &str,
    existing: Option<&CellValue>,
    column_type: Option<&str>,
) -> CellValue {
    let trimmed = raw.trim();
    match existing {
        Some(CellValue::Int(_)) => {
            if let Ok(v) = trimmed.parse::<i64>() {
                return CellValue::Int(v);
            }
        }
        Some(CellValue::Uint(_)) => {
            if let Ok(v) = trimmed.parse::<u64>() {
                return CellValue::Uint(v);
            }
        }
        Some(CellValue::Float(_)) => {
            if let Ok(v) = trimmed.parse::<f64>()
                && v.is_finite()
            {
                return CellValue::Float(v);
            }
        }
        Some(CellValue::Bool(_)) => {
            if trimmed.eq_ignore_ascii_case("true") || trimmed == "1" {
                return CellValue::Bool(true);
            }
            if trimmed.eq_ignore_ascii_case("false") || trimmed == "0" {
                return CellValue::Bool(false);
            }
        }
        Some(CellValue::Json(_)) => {
            return CellValue::Json(raw.to_owned());
        }
        None | Some(CellValue::Null) => {
            if let Some(ty) = column_type {
                let lower = ty.to_ascii_lowercase();
                if lower.contains("bool") || lower == "bit" || lower.starts_with("bit(") {
                    if trimmed.eq_ignore_ascii_case("true") || trimmed == "1" {
                        return CellValue::Bool(true);
                    }
                    if trimmed.eq_ignore_ascii_case("false") || trimmed == "0" {
                        return CellValue::Bool(false);
                    }
                } else if lower.contains("unsigned")
                    && (lower.contains("int") || lower.contains("serial"))
                {
                    if let Ok(v) = trimmed.parse::<u64>() {
                        return CellValue::Uint(v);
                    }
                } else if lower.contains("int") || lower.contains("serial") {
                    if let Ok(v) = trimmed.parse::<i64>() {
                        return CellValue::Int(v);
                    }
                } else if lower.contains("float")
                    || lower.contains("double")
                    || lower.contains("real")
                {
                    if let Ok(v) = trimmed.parse::<f64>()
                        && v.is_finite()
                    {
                        return CellValue::Float(v);
                    }
                } else if lower.contains("json") {
                    return CellValue::Json(raw.to_owned());
                }
            }
        }
        Some(CellValue::Text(_)) | Some(CellValue::Bytes(_)) => {}
    }
    CellValue::Text(raw.to_owned())
}

// Global in-process dataset registry shared between `navidog-native` and `navidog-data-table`.

fn registry() -> &'static RwLock<HashMap<u64, Arc<RwLock<GridDataset>>>> {
    static STORE: OnceLock<RwLock<HashMap<u64, Arc<RwLock<GridDataset>>>>> = OnceLock::new();
    STORE.get_or_init(|| RwLock::new(HashMap::new()))
}

static NEXT_DATASET_ID: AtomicU64 = AtomicU64::new(1);

/// Registers a new `GridDataset` and returns its unique handle ID.
pub fn insert_dataset(dataset: GridDataset) -> u64 {
    let id = NEXT_DATASET_ID.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut map) = registry().write() {
        map.insert(id, Arc::new(RwLock::new(dataset)));
    }
    id
}

/// Looks up a registered `GridDataset` handle by ID.
pub fn get_dataset(id: u64) -> Option<Arc<RwLock<GridDataset>>> {
    registry().read().ok()?.get(&id).cloned()
}

/// Disposes a dataset handle and frees its backing rows once all readers drop their `Arc`.
pub fn remove_dataset(id: u64) -> bool {
    registry()
        .write()
        .ok()
        .is_some_and(|mut map| map.remove(&id).is_some())
}

/// Formats a [`CellValue`] losslessly for export without truncating binary payloads.
fn cell_lossless_text(cell: &CellValue) -> Cow<'_, str> {
    match cell {
        CellValue::Bytes(bytes) => {
            use std::fmt::Write as _;
            let mut out = String::with_capacity(2 + bytes.len() * 2);
            out.push_str("0x");
            for &b in bytes {
                let _ = write!(out, "{b:02X}");
            }
            Cow::Owned(out)
        }
        _ => cell.display_cow(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_cols() -> Vec<ResultColumn> {
        vec![
            ResultColumn {
                name: "id".into(),
                data_type: "INTEGER".into(),
                primary_key: true,
                foreign_key: false,
                nullable: false,
                comment: None,
            },
            ResultColumn {
                name: "name".into(),
                data_type: "TEXT".into(),
                primary_key: false,
                foreign_key: false,
                nullable: true,
                comment: None,
            },
            ResultColumn {
                name: "detail".into(),
                data_type: "TEXT".into(),
                primary_key: false,
                foreign_key: false,
                nullable: true,
                comment: None,
            },
        ]
    }

    #[test]
    fn staged_edits_revert_inserts_deletes_and_row_changes() {
        let mut ds = GridDataset::new(
            sample_cols(),
            vec![
                vec![
                    CellValue::Int(1),
                    CellValue::Text("Alice".into()),
                    CellValue::Null,
                ],
                vec![
                    CellValue::Int(2),
                    CellValue::Text("Bob".into()),
                    CellValue::Text("note".into()),
                ],
            ],
        );

        assert_eq!(ds.row_count(), 2);
        assert_eq!(ds.cell_display(0, 2), (Cow::Borrowed("NULL"), true, false));
        assert_eq!(ds.cell_edit_text(0, 2), "");

        // Leaving NULL empty is a no-op
        assert!(!ds.set_cell_from_input(0, 2, ""));
        assert_eq!(ds.pending_change_count(), 0);

        // Editing a cell marks it dirty
        assert!(ds.set_cell_from_input(0, 1, "Alicia"));
        assert!(ds.is_cell_dirty(0, 1));
        assert_eq!(ds.pending_change_count(), 1);

        // Reverting to original value clears dirty state
        assert!(ds.set_cell_from_input(0, 1, "Alice"));
        assert!(!ds.is_cell_dirty(0, 1));
        assert_eq!(ds.pending_change_count(), 0);

        // Re-edit + delete row 1 + insert row 2
        assert!(ds.set_cell_from_input(0, 1, "Alicia"));
        assert!(ds.delete_rows(&[1], false));
        let ins_idx = ds.add_empty_row().unwrap();
        assert_eq!(ins_idx, 2);
        assert!(ds.set_cell_from_input(2, 0, "3"));
        assert_eq!(ds.cell(2, 0), Some(&CellValue::Int(3)));
        assert!(ds.set_cell_from_input(2, 1, "Cara"));

        let changes = ds.build_row_changes();
        assert_eq!(changes.len(), 3);
        assert_eq!(ds.pending_change_count(), 3);
        assert!(matches!(changes[0], RowChange::Delete { .. }));
        assert!(matches!(changes[1], RowChange::Update { .. }));
        assert!(matches!(changes[2], RowChange::Insert { .. }));

        // Formatting selection directly from Rust memory
        let tsv = ds.format_selection("tsv", &[0, 2], &[0, 1], "sqlite", "test");
        assert_eq!(tsv, "id\tname\n1\tAlicia\n3\tCara");

        // TSV paste auto-appends and handles NULL token
        let pasted = ds.apply_tsv_paste("4\tNULL\n", 3, 0, &[0, 1, 2], true);
        assert!(pasted >= 1);
        assert_eq!(ds.row_count(), 4);
        assert_eq!(ds.cell(3, 0), Some(&CellValue::Int(4)));
        assert_eq!(ds.cell(3, 1), Some(&CellValue::Null));

        // Discard restores clean state
        assert!(ds.discard_changes());
        assert_eq!(ds.row_count(), 2);
        assert_eq!(ds.pending_change_count(), 0);
    }

    #[test]
    fn row_snapshot_and_edit_keep_uint_above_js_safe_integer() {
        let cols = vec![ResultColumn {
            name: "id".into(),
            data_type: "bigint unsigned".into(),
            primary_key: true,
            foreign_key: false,
            nullable: false,
            comment: None,
        }];
        let mut ds = GridDataset::new(
            cols,
            vec![vec![CellValue::Uint(u64::MAX)], vec![CellValue::Null]],
        );
        let snap = ds.row_snapshot(0).unwrap();
        assert_eq!(snap.texts, vec!["18446744073709551615".to_string()]);
        assert_eq!(snap.values[0], CellValue::Uint(u64::MAX));

        assert!(ds.set_cell_from_input(0, 0, "18446744073709551614"));
        assert_eq!(ds.cell(0, 0), Some(&CellValue::Uint(u64::MAX - 1)));
        assert!(ds.set_cell_from_input(1, 0, "18446744073709551615"));
        assert_eq!(ds.cell(1, 0), Some(&CellValue::Uint(u64::MAX)));
    }

    #[test]
    fn parses_unsigned_bigint_above_i64_max_as_uint() {
        assert_eq!(
            parse_cell_from_input(
                "18446744073709551615",
                Some(&CellValue::Null),
                Some("bigint unsigned")
            ),
            CellValue::Uint(u64::MAX)
        );
    }

    #[test]
    fn dataset_registry_roundtrip() {
        let id = insert_dataset(GridDataset::new(sample_cols(), vec![]));
        assert!(get_dataset(id).is_some());
        assert!(remove_dataset(id));
        assert!(get_dataset(id).is_none());
    }

    #[test]
    fn preserves_binary_exact_numeric_update_order_and_mark_applied() {
        let cols = vec![
            ResultColumn {
                name: "id".into(),
                data_type: "BIGINT".into(),
                primary_key: true,
                foreign_key: false,
                nullable: false,
                comment: None,
            },
            ResultColumn {
                name: "amount".into(),
                data_type: "NUMERIC(20,0)".into(),
                primary_key: false,
                foreign_key: false,
                nullable: true,
                comment: None,
            },
            ResultColumn {
                name: "payload".into(),
                data_type: "BLOB".into(),
                primary_key: false,
                foreign_key: false,
                nullable: true,
                comment: None,
            },
        ];
        let payload = vec![0xDE, 0xAD, 0xBE, 0xEF];
        let mut ds = GridDataset::new(
            cols,
            vec![
                vec![CellValue::Int(1), CellValue::Null, CellValue::Bytes(payload.clone())],
                vec![CellValue::Int(2), CellValue::Null, CellValue::Null],
            ],
        );

        // Binary cell cannot be overwritten via plain-text input
        assert!(ds.is_cell_binary(0, 2));
        assert!(!ds.set_cell_from_input(0, 2, "corrupted"));
        assert_eq!(ds.cell(0, 2), Some(&CellValue::Bytes(payload.clone())));

        // NUMERIC(20,0) NULL cell keeps exact text without f64 rounding
        assert!(ds.set_cell_from_input(0, 1, "9007199254740993"));
        assert_eq!(
            ds.cell(0, 1),
            Some(&CellValue::Text("9007199254740993".into()))
        );

        // Lossless cell_detail preserves full 64-bit integer and raw bytes
        assert!(ds.set_cell_from_input(0, 0, "9007199254740993"));
        let int_detail = ds.cell_detail(0, 0).unwrap();
        assert_eq!(int_detail.kind, "int");
        assert_eq!(int_detail.text, "9007199254740993");
        let bin_detail = ds.cell_detail(0, 2).unwrap();
        assert_eq!(bin_detail.kind, "bytes");
        assert_eq!(bin_detail.bytes, Some(payload));

        // Reset and verify first-edit ordering (row 1 edited before row 0 -> 2->3 before 1->2)
        ds.discard_changes();
        assert!(ds.set_cell_from_input(1, 0, "3"));
        assert!(ds.set_cell_from_input(0, 0, "2"));
        let changes = ds.build_row_changes();
        assert_eq!(changes.len(), 2);
        match &changes[0] {
            RowChange::Update { key, changes } => {
                assert_eq!(key.get("id"), Some(&CellValue::Int(2)));
                assert_eq!(changes.get("id"), Some(&CellValue::Int(3)));
            }
            other => panic!("expected first update for id=2, got {other:?}"),
        }
        match &changes[1] {
            RowChange::Update { key, changes } => {
                assert_eq!(key.get("id"), Some(&CellValue::Int(1)));
                assert_eq!(changes.get("id"), Some(&CellValue::Int(2)));
            }
            other => panic!("expected second update for id=1, got {other:?}"),
        }

        // mark_changes_applied folds committed mutations and clears pending changes
        let ins_row = ds.add_empty_row().unwrap();
        assert!(ds.set_cell_from_input(ins_row, 0, "4"));
        assert!(ds.mark_changes_applied());
        assert_eq!(ds.pending_change_count(), 0);
        assert_eq!(ds.row_count(), 3);
        assert_eq!(ds.cell(0, 0), Some(&CellValue::Int(2)));
        assert_eq!(ds.cell(1, 0), Some(&CellValue::Int(3)));
        assert_eq!(ds.cell(2, 0), Some(&CellValue::Int(4)));
        assert!(ds.build_row_changes().is_empty());
    }

    #[test]
    fn cell_flags_matches_cell_display_without_formatting() {
        let mut ds = GridDataset::new(
            sample_cols(),
            vec![vec![CellValue::Int(1), CellValue::Null]],
        );
        assert_eq!(ds.cell_flags(0, 0), (false, false));
        assert_eq!(ds.cell_flags(0, 1), (true, false));

        assert!(ds.set_cell_from_input(0, 1, "Alice"));
        assert_eq!(ds.cell_flags(0, 1), (false, true));

        assert!(ds.set_cell_value(0, 1, CellValue::Null));
        assert_eq!(ds.cell_flags(0, 1), (true, false));
    }

    #[test]
    fn format_selection_preserves_full_binary_and_tsv_escapes() {
        let cols = vec![
            ResultColumn {
                name: "note".into(),
                data_type: "TEXT".into(),
                primary_key: false,
                foreign_key: false,
                nullable: true,
                comment: None,
            },
            ResultColumn {
                name: "blob".into(),
                data_type: "BLOB".into(),
                primary_key: false,
                foreign_key: false,
                nullable: true,
                comment: None,
            },
        ];
        // 32 bytes (> 24-byte display preview cutoff)
        let bytes: Vec<u8> = (0u8..32).collect();
        let expected_hex: String = bytes.iter().map(|b| format!("{b:02X}")).collect();
        let ds = GridDataset::new(
            cols,
            vec![vec![
                CellValue::Text("first\tsecond\nthird\\end".into()),
                CellValue::Bytes(bytes),
            ]],
        );

        let csv = ds.format_selection("csv", &[0], &[0, 1], "postgres", "items");
        assert!(csv.contains(&format!("0x{expected_hex}")));
        assert!(!csv.contains("…"));

        let json = ds.format_selection("json", &[0], &[0, 1], "postgres", "items");
        assert!(json.contains(&format!("0x{expected_hex}")));

        let pg_insert = ds.format_selection("insert", &[0], &[0, 1], "postgres", "items");
        assert!(pg_insert.contains(&format!("'\\x{expected_hex}'::bytea")));

        let sqlite_insert = ds.format_selection("insert", &[0], &[0, 1], "sqlite", "items");
        assert!(sqlite_insert.contains(&format!("X'{expected_hex}'")));

        let tsv_export = ds.format_selection("tsv_export", &[0], &[0, 1], "sqlite", "items");
        assert_eq!(
            tsv_export,
            format!("note\tblob\nfirst\\tsecond\\nthird\\\\end\t0x{expected_hex}")
        );
    }

    #[test]
    fn undo_change_reverts_edits_inserts_deletes_and_pastes_step_by_step() {
        let mut ds = GridDataset::new(
            sample_cols(),
            vec![vec![CellValue::Int(1), CellValue::Text("Alice".into()), CellValue::Null]],
        );
        assert!(!ds.undo_change());

        assert!(ds.set_cell_from_input(0, 1, "Bob"));
        assert!(ds.add_empty_row().is_some());
        assert_eq!(ds.row_count(), 2);
        assert!(ds.delete_rows(&[0], false));
        assert!(ds.is_row_deleted(0));

        // Undo delete
        assert!(ds.undo_change());
        assert!(!ds.is_row_deleted(0));
        assert_eq!(ds.row_count(), 2);

        // Undo insert
        assert!(ds.undo_change());
        assert_eq!(ds.row_count(), 1);
        assert!(ds.is_cell_dirty(0, 1));

        // Undo cell edit
        assert!(ds.undo_change());
        assert!(!ds.is_cell_dirty(0, 1));
        assert_eq!(ds.cell(0, 1), Some(&CellValue::Text("Alice".into())));
        assert!(!ds.undo_change());
    }

    #[test]
    fn set_cells_from_input_records_single_undo_step_for_batch() {
        let mut ds = GridDataset::new(
            sample_cols(),
            vec![
                vec![CellValue::Int(1), CellValue::Text("foo".into()), CellValue::Null],
                vec![CellValue::Int(2), CellValue::Text("foo".into()), CellValue::Null],
                vec![CellValue::Int(3), CellValue::Text("bar".into()), CellValue::Null],
            ],
        );
        let modified = ds.set_cells_from_input(&[
            (0, 1, "baz".into()),
            (1, 1, "baz".into()),
            (2, 1, "bar".into()), // unchanged
        ]);
        assert_eq!(modified, 2);
        assert_eq!(ds.cell(0, 1), Some(&CellValue::Text("baz".into())));
        assert_eq!(ds.cell(1, 1), Some(&CellValue::Text("baz".into())));
        assert_eq!(ds.undo_stack.len(), 1);

        // One undo reverts the entire Replace All batch.
        assert!(ds.undo_change());
        assert_eq!(ds.cell(0, 1), Some(&CellValue::Text("foo".into())));
        assert_eq!(ds.cell(1, 1), Some(&CellValue::Text("foo".into())));
        assert!(!ds.undo_change());
    }

    #[test]
    fn paste_null_into_empty_dataset_records_undo_snapshot() {
        let cols = vec![ResultColumn {
            name: "val".into(),
            data_type: "text".into(),
            primary_key: false,
            foreign_key: false,
            nullable: true,
            comment: None,
        }];
        let mut ds = GridDataset::new(cols, vec![]);
        let modified = ds.apply_tsv_paste("NULL", 0, 0, &[0], true);
        assert_eq!(modified, 0);
        assert_eq!(ds.row_count(), 1);
        assert_eq!(ds.cell(0, 0), Some(&CellValue::Null));

        assert!(ds.undo_change());
        assert_eq!(ds.row_count(), 0);
    }
}
