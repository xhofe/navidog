//! In-process virtualized grid dataset bridge (`NavidogDataset`).

use navidog_core::Dialect;
use navidog_db::{
    CellValue, DatasetCellDetail, DatasetRowSnapshot, DatasetStats, get_dataset, remove_dataset,
};
use nsh_core::prelude::*;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct DatasetCellInput {
    pub row: u32,
    pub col: u32,
    pub text: String,
}

/// In-process tabular dataset operations (on-demand cell/row inspection, staged mutations,
/// clipboard matrix copy/paste, and explicit disposal) without shipping full row arrays to JS.
#[module]
pub struct NavidogDataset;

#[module]
impl NavidogDataset {
    /// Frees a dataset handle and its backing rows from Rust memory.
    pub fn dispose(dataset_id: u64) -> bool {
        remove_dataset(dataset_id)
    }

    /// Returns lightweight row count and pending staged-edit counts for a dataset.
    pub fn stats(dataset_id: u64) -> Result<DatasetStats, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let guard = ds.read().map_err(|_| "dataset lock poisoned".to_owned())?;
        Ok(guard.stats())
    }

    /// Reads one typed `CellValue` on demand.
    pub fn get_cell(dataset_id: u64, row: u32, col: u32) -> Result<Option<CellValue>, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let guard = ds.read().map_err(|_| "dataset lock poisoned".to_owned())?;
        Ok(guard.cell(row as usize, col as usize).cloned())
    }

    /// Reads lossless cell text, kind, and raw bytes (if binary) without JS numeric rounding.
    pub fn get_cell_detail(
        dataset_id: u64,
        row: u32,
        col: u32,
    ) -> Result<Option<DatasetCellDetail>, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let guard = ds.read().map_err(|_| "dataset lock poisoned".to_owned())?;
        Ok(guard.cell_detail(row as usize, col as usize))
    }

    /// Reads one row's values, original values, dirty columns, and delete status (Inspector Row Details).
    pub fn get_row_snapshot(
        dataset_id: u64,
        row: u32,
    ) -> Result<Option<DatasetRowSnapshot>, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let guard = ds.read().map_err(|_| "dataset lock poisoned".to_owned())?;
        Ok(guard.row_snapshot(row as usize))
    }

    /// Sets a single cell to a typed `CellValue` and returns updated `DatasetStats`.
    pub fn set_cell(
        dataset_id: u64,
        row: u32,
        col: u32,
        value: CellValue,
    ) -> Result<DatasetStats, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let mut guard = ds.write().map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.set_cell_value(row as usize, col as usize, value);
        Ok(guard.stats())
    }

    /// Commits raw text input into a single cell (preserving SQL/existing type) and returns `DatasetStats`.
    pub fn set_cell_input(
        dataset_id: u64,
        row: u32,
        col: u32,
        text: String,
    ) -> Result<DatasetStats, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let mut guard = ds.write().map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.set_cell_from_input(row as usize, col as usize, &text);
        Ok(guard.stats())
    }

    /// Commits a batch of raw text cell inputs as a single undo step and returns `DatasetStats`.
    pub fn set_cells_input(
        dataset_id: u64,
        edits: Vec<DatasetCellInput>,
    ) -> Result<DatasetStats, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let batch: Vec<(usize, usize, String)> = edits
            .into_iter()
            .map(|e| (e.row as usize, e.col as usize, e.text))
            .collect();
        let mut guard = ds.write().map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.set_cells_from_input(&batch);
        Ok(guard.stats())
    }

    /// Appends a blank pending insert row and returns updated `DatasetStats`.
    pub fn add_row(dataset_id: u64) -> Result<DatasetStats, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let mut guard = ds.write().map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.add_empty_row();
        Ok(guard.stats())
    }

    /// Duplicates an existing row into pending inserts and returns updated `DatasetStats`.
    pub fn duplicate_row(dataset_id: u64, row: u32) -> Result<DatasetStats, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let mut guard = ds.write().map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.duplicate_row(row as usize);
        Ok(guard.stats())
    }

    /// Marks or toggles row deletion (and drops pending inserted rows), returning `DatasetStats`.
    pub fn delete_rows(
        dataset_id: u64,
        rows: Vec<u32>,
        toggle: bool,
    ) -> Result<DatasetStats, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let indices: Vec<usize> = rows.into_iter().map(|r| r as usize).collect();
        let mut guard = ds.write().map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.delete_rows(&indices, toggle);
        Ok(guard.stats())
    }

    /// Discards all staged edits, pending inserts, and pending deletes, returning `DatasetStats`.
    pub fn discard_changes(dataset_id: u64) -> Result<DatasetStats, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let mut guard = ds.write().map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.discard_changes();
        Ok(guard.stats())
    }

    /// Reverts the most recent staged mutation (edit, insert, delete, paste), returning `DatasetStats`.
    pub fn undo_change(dataset_id: u64) -> Result<DatasetStats, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let mut guard = ds.write().map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.undo_change();
        Ok(guard.stats())
    }

    /// Applies a TSV clipboard matrix directly into the dataset in Rust and returns `DatasetStats`.
    pub fn paste_tsv(
        dataset_id: u64,
        text: String,
        anchor_row: u32,
        anchor_col: u32,
        display_to_orig: Vec<u32>,
        treat_null_literal: bool,
    ) -> Result<DatasetStats, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let map: Vec<usize> = display_to_orig.into_iter().map(|c| c as usize).collect();
        let mut guard = ds.write().map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.apply_tsv_paste(
            &text,
            anchor_row as usize,
            anchor_col as usize,
            &map,
            treat_null_literal,
        );
        Ok(guard.stats())
    }

    /// Formats a rectangular selection (`tsv`, `csv`, `json`, `insert`) directly from Rust memory.
    pub fn format_selection(
        dataset_id: u64,
        format: String,
        rows: Vec<u32>,
        cols: Vec<u32>,
        dialect: Dialect,
        table: String,
    ) -> Result<String, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let row_indices: Vec<usize> = rows.into_iter().map(|r| r as usize).collect();
        let col_indices: Vec<usize> = cols.into_iter().map(|c| c as usize).collect();
        let dialect_str = match dialect {
            Dialect::MySql => "mysql",
            Dialect::MariaDb => "mariadb",
            Dialect::Postgres => "postgres",
            Dialect::Sqlite => "sqlite",
            Dialect::Redis => "redis",
        };
        let guard = ds.read().map_err(|_| "dataset lock poisoned".to_owned())?;
        Ok(guard.format_selection(&format, &row_indices, &col_indices, dialect_str, &table))
    }
}
