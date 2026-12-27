use anyhow::{Result, bail};
use navidog_core::Dialect;

use crate::types::{
    CellValue, FilterCombinator, FilterCondition, FilterOperator, RowChange, SortDirection,
    SortSpec,
};

/// Quotes a single SQL identifier according to dialect rules.
pub fn quote_ident(dialect: Dialect, ident: &str) -> String {
    match dialect {
        Dialect::MySql | Dialect::MariaDb => format!("`{}`", ident.replace('`', "``")),
        Dialect::Postgres | Dialect::Sqlite | Dialect::Redis => {
            format!("\"{}\"", ident.replace('"', "\"\""))
        }
    }
}

/// Quotes an optionally schema-qualified table or object reference.
pub fn quote_table(dialect: Dialect, schema: Option<&str>, table: &str) -> String {
    match schema.filter(|s| !s.is_empty()) {
        Some(sc) => format!("{}.{}", quote_ident(dialect, sc), quote_ident(dialect, table)),
        None => quote_ident(dialect, table),
    }
}

/// Escapes a string literal with single quotes.
pub fn quote_string(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// Formats a [`CellValue`] as a dialect-valid SQL literal for previews and staged mutations.
pub fn format_cell_sql(dialect: Dialect, value: &CellValue) -> String {
    match value {
        CellValue::Null => "NULL".to_owned(),
        CellValue::Bool(b) => match dialect {
            Dialect::Sqlite => if *b { "1" } else { "0" }.to_owned(),
            _ => if *b { "TRUE" } else { "FALSE" }.to_owned(),
        },
        CellValue::Int(i) => i.to_string(),
        CellValue::Uint(u) => u.to_string(),
        CellValue::Float(f) => {
            if f.is_finite() {
                f.to_string()
            } else {
                "NULL".to_owned()
            }
        }
        CellValue::Text(s) | CellValue::Json(s) => quote_string(s),
        CellValue::Bytes(bytes) => {
            use std::fmt::Write as _;
            let extra = match dialect {
                Dialect::Postgres => 11, // '\x'::bytea
                Dialect::MySql | Dialect::MariaDb | Dialect::Sqlite | Dialect::Redis => 3, // X''
            };
            let mut out = String::with_capacity(bytes.len() * 2 + extra);
            match dialect {
                Dialect::Postgres => out.push_str("'\\x"),
                Dialect::MySql | Dialect::MariaDb | Dialect::Sqlite | Dialect::Redis => {
                    out.push_str("X'")
                }
            }
            for &b in bytes {
                let _ = write!(out, "{b:02X}");
            }
            match dialect {
                Dialect::Postgres => out.push_str("'::bytea"),
                Dialect::MySql | Dialect::MariaDb | Dialect::Sqlite | Dialect::Redis => {
                    out.push('\'')
                }
            }
            out
        }
    }
}

/// Combines optional raw `WHERE` input and structured / row-level Raw SQL filter conditions.
pub fn build_where_clause(
    dialect: Dialect,
    raw_where: Option<&str>,
    filters: &[FilterCondition],
    combinator: FilterCombinator,
) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(raw) = raw_where.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("({raw})"));
    }

    if !filters.is_empty() {
        let joiner = match combinator {
            FilterCombinator::And => " AND ",
            FilterCombinator::Or => " OR ",
        };
        let rendered: Vec<String> = filters
            .iter()
            .filter_map(|f| render_filter_condition(dialect, f))
            .collect();
        if !rendered.is_empty() {
            parts.push(format!("({})", rendered.join(joiner)));
        }
    }

    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" AND "))
    }
}

fn render_filter_condition(dialect: Dialect, f: &FilterCondition) -> Option<String> {
    let val = f.value.as_deref().unwrap_or("");
    if f.operator == FilterOperator::RawSql {
        let trimmed = val.trim();
        if trimmed.is_empty() {
            return None;
        }
        return Some(format!("({trimmed})"));
    }

    if f.column.trim().is_empty() {
        return None;
    }

    let col = quote_ident(dialect, &f.column);
    let text_col = match dialect {
        Dialect::Postgres => format!("CAST({col} AS TEXT)"),
        _ => col.clone(),
    };

    let sql = match f.operator {
        FilterOperator::Eq => format!("{col} = {}", quote_string(val)),
        FilterOperator::Neq => format!("{col} <> {}", quote_string(val)),
        FilterOperator::Gt => format!("{col} > {}", quote_string(val)),
        FilterOperator::Gte => format!("{col} >= {}", quote_string(val)),
        FilterOperator::Lt => format!("{col} < {}", quote_string(val)),
        FilterOperator::Lte => format!("{col} <= {}", quote_string(val)),
        FilterOperator::Contains => {
            format!("{text_col} LIKE {}", quote_string(&format!("%{val}%")))
        }
        FilterOperator::NotContains => {
            format!("{text_col} NOT LIKE {}", quote_string(&format!("%{val}%")))
        }
        FilterOperator::ContainsCi => match dialect {
            Dialect::Postgres => format!("{text_col} ILIKE {}", quote_string(&format!("%{val}%"))),
            Dialect::MySql | Dialect::MariaDb => {
                format!("LOWER({col}) LIKE LOWER({})", quote_string(&format!("%{val}%")))
            }
            Dialect::Sqlite | Dialect::Redis => format!(
                "LOWER(CAST({col} AS TEXT)) LIKE LOWER({})",
                quote_string(&format!("%{val}%"))
            ),
        },
        FilterOperator::NotContainsCi => match dialect {
            Dialect::Postgres => {
                format!("{text_col} NOT ILIKE {}", quote_string(&format!("%{val}%")))
            }
            Dialect::MySql | Dialect::MariaDb => format!(
                "LOWER({col}) NOT LIKE LOWER({})",
                quote_string(&format!("%{val}%"))
            ),
            Dialect::Sqlite | Dialect::Redis => format!(
                "LOWER(CAST({col} AS TEXT)) NOT LIKE LOWER({})",
                quote_string(&format!("%{val}%"))
            ),
        },
        FilterOperator::StartsWith => {
            format!("{text_col} LIKE {}", quote_string(&format!("{val}%")))
        }
        FilterOperator::EndsWith => {
            format!("{text_col} LIKE {}", quote_string(&format!("%{val}")))
        }
        FilterOperator::Like => format!("{text_col} LIKE {}", quote_string(val)),
        FilterOperator::NotLike => format!("{text_col} NOT LIKE {}", quote_string(val)),
        FilterOperator::IsNull => format!("{col} IS NULL"),
        FilterOperator::IsNotNull => format!("{col} IS NOT NULL"),
        FilterOperator::In => {
            let items = split_csv_items(val);
            if items.is_empty() {
                format!("{col} IN (NULL)")
            } else {
                format!("{col} IN ({items})")
            }
        }
        FilterOperator::NotIn => {
            let items = split_csv_items(val);
            if items.is_empty() {
                return None;
            }
            format!("{col} NOT IN ({items})")
        }
        FilterOperator::Between => {
            let (low, high) = parse_between_bounds(val)?;
            format!("{col} BETWEEN {} AND {}", quote_string(low), quote_string(high))
        }
        FilterOperator::RawSql => unreachable!("handled above"),
    };
    Some(sql)
}

fn split_csv_items(val: &str) -> String {
    val.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(quote_string)
        .collect::<Vec<_>>()
        .join(", ")
}

fn parse_between_bounds(val: &str) -> Option<(&str, &str)> {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some((a, b)) = trimmed.split_once(',') {
        let a = a.trim();
        let b = b.trim();
        if !a.is_empty() && !b.is_empty() {
            return Some((a, b));
        }
        if !a.is_empty() {
            return Some((a, a));
        }
        return None;
    }
    // Also accept `a AND b` (case-insensitive) for users accustomed to SQL BETWEEN syntax.
    let lower = trimmed.to_ascii_lowercase();
    if let Some(pos) = lower.find(" and ") {
        let a = trimmed[..pos].trim();
        let b = trimmed[pos + 5..].trim();
        if !a.is_empty() && !b.is_empty() {
            return Some((a, b));
        }
    }
    Some((trimmed, trimmed))
}

/// Builds an `ORDER BY ...` fragment from multi-column sort specs.
pub fn build_order_by(dialect: Dialect, sorts: &[SortSpec]) -> Option<String> {
    if sorts.is_empty() {
        return None;
    }
    let cols = sorts
        .iter()
        .map(|s| {
            let dir = match s.direction {
                SortDirection::Asc => "ASC",
                SortDirection::Desc => "DESC",
            };
            format!("{} {dir}", quote_ident(dialect, &s.column))
        })
        .collect::<Vec<_>>()
        .join(", ");
    Some(cols)
}

/// Converts staged [`RowChange`] items into reviewable dialect-specific SQL statements.
pub fn build_row_change_sql(
    dialect: Dialect,
    schema: Option<&str>,
    table: &str,
    changes: &[RowChange],
) -> Result<Vec<String>> {
    let target = quote_table(dialect, schema, table);
    let mut stmts = Vec::with_capacity(changes.len());

    for change in changes {
        match change {
            RowChange::Insert { values } => {
                if values.is_empty() {
                    stmts.push(format!("INSERT INTO {target} DEFAULT VALUES;"));
                } else {
                    let cols = values
                        .keys()
                        .map(|k| quote_ident(dialect, k))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let vals = values
                        .values()
                        .map(|v| format_cell_sql(dialect, v))
                        .collect::<Vec<_>>()
                        .join(", ");
                    stmts.push(format!("INSERT INTO {target} ({cols}) VALUES ({vals});"));
                }
            }
            RowChange::Update { key, changes } => {
                if key.is_empty() {
                    bail!("cannot build UPDATE without a row key");
                }
                if changes.is_empty() {
                    continue;
                }
                let set_clause = changes
                    .iter()
                    .map(|(k, v)| {
                        format!("{} = {}", quote_ident(dialect, k), format_cell_sql(dialect, v))
                    })
                    .collect::<Vec<_>>()
                    .join(", ");
                let where_clause = build_key_predicate(dialect, key);
                stmts.push(format!("UPDATE {target} SET {set_clause} WHERE {where_clause};"));
            }
            RowChange::Delete { key } => {
                if key.is_empty() {
                    bail!("cannot build DELETE without a row key");
                }
                let where_clause = build_key_predicate(dialect, key);
                stmts.push(format!("DELETE FROM {target} WHERE {where_clause};"));
            }
        }
    }

    Ok(stmts)
}

fn build_key_predicate(
    dialect: Dialect,
    key: &std::collections::BTreeMap<String, CellValue>,
) -> String {
    key.iter()
        .map(|(k, v)| {
            let ident = quote_ident(dialect, k);
            if v.is_null() {
                format!("{ident} IS NULL")
            } else {
                format!("{ident} = {}", format_cell_sql(dialect, v))
            }
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn generates_dialect_quoted_mutations_and_filters() {
        let mut key = BTreeMap::new();
        key.insert("id".into(), CellValue::Int(42));
        let mut patch = BTreeMap::new();
        patch.insert("name".into(), CellValue::Text("O'Neil".into()));
        patch.insert("deleted_at".into(), CellValue::Null);

        let sql = build_row_change_sql(
            Dialect::Postgres,
            Some("public"),
            "users",
            &[RowChange::Update {
                key,
                changes: patch,
            }],
        )
        .unwrap();
        assert_eq!(
            sql[0],
            "UPDATE \"public\".\"users\" SET \"deleted_at\" = NULL, \"name\" = 'O''Neil' WHERE \"id\" = 42;"
        );

        let where_clause = build_where_clause(
            Dialect::MySql,
            Some("active = 1"),
            &[FilterCondition {
                column: "email".into(),
                operator: FilterOperator::Contains,
                value: Some("@navidog.dev".into()),
            }],
            FilterCombinator::And,
        )
        .unwrap();
        assert_eq!(
            where_clause,
            "(active = 1) AND (`email` LIKE '%@navidog.dev%')"
        );
    }

    #[test]
    fn builds_tableplus_operators_and_row_level_raw_sql() {
        let pg_where = build_where_clause(
            Dialect::Postgres,
            None,
            &[
                FilterCondition {
                    column: "relname".into(),
                    operator: FilterOperator::Contains,
                    value: Some("stats".into()),
                },
                FilterCondition {
                    column: "relnamespace".into(),
                    operator: FilterOperator::Eq,
                    value: Some("11".into()),
                },
                FilterCondition {
                    column: "relkind".into(),
                    operator: FilterOperator::NotIn,
                    value: Some("i, t".into()),
                },
                FilterCondition {
                    column: "relpages".into(),
                    operator: FilterOperator::Between,
                    value: Some("10, 50".into()),
                },
                FilterCondition {
                    column: "".into(),
                    operator: FilterOperator::RawSql,
                    value: Some("reltuples > 0".into()),
                },
                FilterCondition {
                    column: "".into(),
                    operator: FilterOperator::RawSql,
                    value: Some("   ".into()),
                },
            ],
            FilterCombinator::And,
        )
        .unwrap();
        assert_eq!(
            pg_where,
            "(CAST(\"relname\" AS TEXT) LIKE '%stats%' AND \"relnamespace\" = '11' AND \"relkind\" NOT IN ('i', 't') AND \"relpages\" BETWEEN '10' AND '50' AND (reltuples > 0))"
        );

        let pg_ci = build_where_clause(
            Dialect::Postgres,
            None,
            &[
                FilterCondition {
                    column: "name".into(),
                    operator: FilterOperator::ContainsCi,
                    value: Some("Alice".into()),
                },
                FilterCondition {
                    column: "note".into(),
                    operator: FilterOperator::NotContainsCi,
                    value: Some("spam".into()),
                },
            ],
            FilterCombinator::Or,
        )
        .unwrap();
        assert_eq!(
            pg_ci,
            "(CAST(\"name\" AS TEXT) ILIKE '%Alice%' OR CAST(\"note\" AS TEXT) NOT ILIKE '%spam%')"
        );

        let sqlite_where = build_where_clause(
            Dialect::Sqlite,
            None,
            &[
                FilterCondition {
                    column: "title".into(),
                    operator: FilterOperator::ContainsCi,
                    value: Some("Doc".into()),
                },
                FilterCondition {
                    column: "code".into(),
                    operator: FilterOperator::Like,
                    value: Some("A_%".into()),
                },
                FilterCondition {
                    column: "code".into(),
                    operator: FilterOperator::NotLike,
                    value: Some("Z%".into()),
                },
                FilterCondition {
                    column: "created_at".into(),
                    operator: FilterOperator::Between,
                    value: Some("2026-01-01 AND 2026-12-31".into()),
                },
            ],
            FilterCombinator::And,
        )
        .unwrap();
        assert_eq!(
            sqlite_where,
            "(LOWER(CAST(\"title\" AS TEXT)) LIKE LOWER('%Doc%') AND \"code\" LIKE 'A_%' AND \"code\" NOT LIKE 'Z%' AND \"created_at\" BETWEEN '2026-01-01' AND '2026-12-31')"
        );

        assert_eq!(
            build_where_clause(
                Dialect::Sqlite,
                None,
                &[FilterCondition {
                    column: "".into(),
                    operator: FilterOperator::RawSql,
                    value: Some("   ".into()),
                }],
                FilterCombinator::And,
            ),
            None
        );
    }
}
