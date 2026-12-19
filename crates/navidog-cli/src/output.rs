use std::io;

use clap::ValueEnum;
use comfy_table::{ContentArrangement, Table, presets::UTF8_FULL_CONDENSED};
use navidog_mcp::{AppResult, McpAppError};
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum OutputFormat {
    Table,
    Json,
    Csv,
}

impl OutputFormat {
    pub fn resolve(json_flag: bool, format: Option<OutputFormat>) -> Self {
        if json_flag {
            Self::Json
        } else {
            format.unwrap_or(Self::Table)
        }
    }
}

pub fn print_json<T: Serialize>(value: &T) -> AppResult<()> {
    let text = serde_json::to_string_pretty(value)
        .map_err(|e| McpAppError::runtime(format!("failed to format JSON: {e}")))?;
    println!("{text}");
    Ok(())
}

pub fn print_table(headers: &[String], rows: &[Vec<String>]) {
    let mut table = Table::new();
    table
        .load_preset(UTF8_FULL_CONDENSED)
        .set_content_arrangement(ContentArrangement::Dynamic)
        .set_header(headers);
    for row in rows {
        table.add_row(row);
    }
    println!("{table}");
}

pub fn print_csv(headers: &[String], rows: &[Vec<String>]) -> AppResult<()> {
    let mut wtr = csv::Writer::from_writer(io::stdout());
    wtr.write_record(headers)
        .map_err(|e| McpAppError::runtime(format!("failed to write CSV header: {e}")))?;
    for row in rows {
        wtr.write_record(row)
            .map_err(|e| McpAppError::runtime(format!("failed to write CSV row: {e}")))?;
    }
    wtr.flush()
        .map_err(|e| McpAppError::runtime(format!("failed to flush CSV output: {e}")))?;
    Ok(())
}

pub fn json_cell_to_string(v: &Value) -> String {
    match v {
        Value::Null => "NULL".to_owned(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

pub fn emit_error(err: &McpAppError, json_mode: bool) {
    if json_mode {
        let payload = serde_json::json!({
            "error": {
                "code": err.code,
                "message": err.message,
            }
        });
        eprintln!(
            "{}",
            serde_json::to_string_pretty(&payload).unwrap_or_else(|_| err.to_string())
        );
    } else {
        eprintln!("Error [{}]: {}", err.code, err.message);
    }
}
