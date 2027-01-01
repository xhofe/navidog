use navidog_core::Dialect;
use navidog_db::{CellValue, quote_ident};
use tokio_postgres::types::{Kind, Type};

pub(crate) fn pg_type_display_name(ty: &Type) -> String {
    match ty.kind() {
        Kind::Array(inner) => format!("{}[]", inner.name()),
        _ => ty.name().to_owned(),
    }
}

pub(crate) fn decode_pg_bytea_hex(s: &str) -> Option<Vec<u8>> {
    let hex = s.strip_prefix("\\x")?;
    if !hex.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    let bytes = hex.as_bytes();
    for pair in bytes.chunks_exact(2) {
        let hi = (pair[0] as char).to_digit(16)?;
        let lo = (pair[1] as char).to_digit(16)?;
        out.push(((hi << 4) | lo) as u8);
    }
    Some(out)
}

/// Converts a PostgreSQL simple-query text value into a typed `CellValue`.
///
/// Using PostgreSQL's simple query protocol delegates formatting of every built-in and
/// user-defined type (`timestamptz`, `numeric`, `uuid`, `inet`, `interval`, enums, arrays,
/// ranges, PostGIS, etc.) to the server's own `typoutput` function so values are never lost
/// to binary `FromSql` mismatches.
/// PostgreSQL identifier quoting like `quote_ident`: bare when the name is a
/// plain lowercase identifier, double-quoted otherwise.
pub(crate) fn pg_ident(name: &str) -> String {
    let safe = !name.is_empty()
        && name.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_lowercase() || b == b'_' || (i > 0 && (b.is_ascii_digit() || b == b'$'))
        });
    // `quote_ident` in navidog-db always quotes; keep bare safe names bare.
    if safe {
        name.to_owned()
    } else {
        navidog_db::quote_ident(Dialect::Postgres, name)
    }
}

/// Maps a `pg_constraint.conf*type` code to its referential action keyword,
/// appending the `SET NULL`/`SET DEFAULT` column list when present.
pub(crate) fn pg_fk_action(code: &str, set_cols: &[String]) -> Option<String> {
    let action = match code.trim() {
        "a" => "NO ACTION",
        "r" => "RESTRICT",
        "c" => "CASCADE",
        "n" => "SET NULL",
        "d" => "SET DEFAULT",
        _ => return None,
    };
    if matches!(action, "SET NULL" | "SET DEFAULT") && !set_cols.is_empty() {
        let quoted: Vec<String> = set_cols.iter().map(|c| pg_ident(c)).collect();
        Some(format!("{action} ({})", quoted.join(", ")))
    } else {
        Some(action.to_owned())
    }
}

pub(crate) fn pg_is_system_ns(ns: &str) -> bool {
    matches!(ns, "pg_catalog" | "information_schema")
}

/// Derives the structured `(base, schema, length, scale)` for a column from
/// `pg_type`/`atttypmod`, using pg_dump short names. Built-in-ness is decided
/// by namespace only, so a user type named like a built-in (e.g. `public.text`)
/// keeps its schema. Types whose typmod cannot be represented structurally
/// (arrays, intervals, the internal `"char"` type) keep the server-rendered
/// `format_type` spelling as the base (passthrough), with user element types
/// schema-qualified so the spelling resolves under any `search_path`.
pub(crate) fn pg_structured_type(
    typname: &str,
    typmod: i32,
    type_ns: &str,
    formatted: &str,
    elem: Option<(&str, &str)>,
) -> (String, Option<String>, Option<i32>, Option<i32>) {
    let formatted = formatted.trim();
    // The internal single-byte `"char"` type is not the SQL `char` alias.
    if typname == "char" && pg_is_system_ns(type_ns) {
        return (formatted.to_owned(), None, None, None);
    }
    if typname.starts_with('_') {
        if let Some((elem_name, elem_ns)) = elem {
            if !pg_is_system_ns(elem_ns) && !formatted.contains('(') {
                let elem_base = if elem_name == "bpchar" && typmod > 0 {
                    "char"
                } else {
                    elem_name
                };
                return (
                    format!(
                        "{}.{}[]",
                        navidog_db::quote_ident(Dialect::Postgres, elem_ns),
                        navidog_db::quote_ident(Dialect::Postgres, elem_base)
                    ),
                    None,
                    None,
                    None,
                );
            }
        }
        return (formatted.to_owned(), None, None, None);
    }
    // Interval typmod packs field restrictions + precision; keep the server
    // spelling (e.g. `interval day to second(2)`) instead of losing it.
    // System types only: a user type named `interval` must stay schema-bound.
    if typname == "interval" && pg_is_system_ns(type_ns) {
        return (formatted.to_owned(), None, None, None);
    }
    let system_ns = pg_is_system_ns(type_ns);
    // `bpchar` aliases to `char` only with a length; unbounded stays `bpchar`.
    // Aliasing and typmod decoding apply to system types only: a user type
    // named e.g. `timestamp` must not gain a precision it does not accept.
    let base = if system_ns && typname == "bpchar" && typmod > 0 {
        "char"
    } else {
        typname
    }
    .to_owned();
    let type_schema = if system_ns {
        None
    } else {
        Some(type_ns.to_owned())
    };
    let (length, scale) = if !system_ns {
        (None, None)
    } else {
        match base.as_str() {
            // typmod packs length+4 for char/varchar; bit/varbit store it directly.
            "varchar" | "char" => ((typmod > 0).then(|| typmod - 4), None),
            "bit" | "varbit" => ((typmod > 0).then_some(typmod), None),
            // typmod packs ((precision << 16) | sign-extended 11-bit scale) + 4.
            "numeric" => {
                if typmod >= 4 {
                    let packed = typmod - 4;
                    let raw_scale = packed & 0x7ff;
                    let scale = if raw_scale & 0x400 != 0 {
                        raw_scale - 0x800
                    } else {
                        raw_scale
                    };
                    (Some(packed >> 16), Some(scale))
                } else {
                    (None, None)
                }
            }
            // Temporal precision is stored directly; -1 means the default of 6,
            // which pg_dump/Navicat spell out as e.g. `timestamptz(6)`.
            "timestamp" | "timestamptz" | "time" | "timetz" => {
                (Some(if typmod < 0 { 6 } else { typmod }), None)
            }
            _ => (None, None),
        }
    };
    (base, type_schema, length, scale)
}

pub(crate) fn pg_simple_cell(raw: Option<&str>, data_type: Option<&str>) -> CellValue {
    let Some(s) = raw else {
        return CellValue::Null;
    };
    let ty = data_type.unwrap_or("").trim().to_ascii_lowercase();
    match ty.as_str() {
        "bool" | "boolean" => match s {
            "t" | "true" => CellValue::Bool(true),
            "f" | "false" => CellValue::Bool(false),
            _ => CellValue::Text(s.to_owned()),
        },
        "int2" | "int4" | "int8" | "smallint" | "integer" | "bigint" => s
            .parse::<i64>()
            .map(CellValue::Int)
            .unwrap_or_else(|_| CellValue::Text(s.to_owned())),
        "float4" | "float8" | "real" | "double precision" => s
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
            .map(CellValue::Float)
            .unwrap_or_else(|| CellValue::Text(s.to_owned())),
        "json" | "jsonb" => CellValue::Json(s.to_owned()),
        "bytea" => decode_pg_bytea_hex(s)
            .map(CellValue::Bytes)
            .unwrap_or_else(|| CellValue::Text(s.to_owned())),
        // Preserve exact string representation for numeric/decimal, timestamps, dates,
        // intervals, uuid, inet, arrays, enums, custom types, and text.
        _ => CellValue::Text(s.to_owned()),
    }
}

pub(crate) fn split_pg_statements(sql: &str) -> Vec<String> {
    navidog_sql::split_statements(Dialect::Postgres, sql)
        .into_iter()
        .map(|s| s.text)
        .collect()
}

/// Strips leading whitespace and SQL comments (`--` and PostgreSQL nested `/* /* */ */`)
/// and returns the remaining slice.
pub(crate) fn strip_leading_pg_comments(sql: &str) -> &str {
    let mut s = sql.trim_start();
    loop {
        if let Some(rest) = s.strip_prefix("--") {
            s = rest
                .split_once('\n')
                .map(|(_, r)| r)
                .unwrap_or("")
                .trim_start();
        } else if let Some(rest) = s.strip_prefix("/*") {
            let bytes = rest.as_bytes();
            let mut depth = 1usize;
            let mut i = 0;
            while i < bytes.len() && depth > 0 {
                if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            s = if depth == 0 {
                rest[i..].trim_start()
            } else {
                ""
            };
        } else {
            break;
        }
    }
    s
}

/// Extracts up to `max_words` leading uppercase ASCII SQL words, skipping whitespace and comments
/// (including newlines and PostgreSQL nested block comments).
pub(crate) fn leading_pg_words(sql: &str, max_words: usize) -> Vec<String> {
    let mut out = Vec::with_capacity(max_words);
    let mut s = sql;
    while out.len() < max_words {
        s = strip_leading_pg_comments(s);
        let word_len = s
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
            .count();
        if word_len == 0 {
            break;
        }
        out.push(s[..word_len].to_ascii_uppercase());
        s = &s[word_len..];
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PgTxAction {
    None,
    /// Statement starts (or chains into) an open transaction that must be protected from eviction.
    Begin,
    /// Statement ends the active transaction so the client may return to normal LRU eviction.
    End,
}

/// Classifies PostgreSQL transaction-control statements while respecting nested comments,
/// multi-line savepoint rollbacks (`ROLLBACK [WORK|TRANSACTION] TO [SAVEPOINT]`),
/// 2PC (`COMMIT/ROLLBACK PREPARED`), and chained transactions (`AND CHAIN` vs `AND NO CHAIN`).
pub(crate) fn classify_pg_tx_stmt(sql: &str) -> PgTxAction {
    let words = leading_pg_words(sql, 6);
    let Some(first) = words.first().map(String::as_str) else {
        return PgTxAction::None;
    };
    let has_and_chain = words.windows(2).any(|w| w[0] == "AND" && w[1] == "CHAIN");
    match first {
        "BEGIN" | "START" => PgTxAction::Begin,
        "COMMIT" | "END" => {
            if words.get(1).map(String::as_str) == Some("PREPARED") {
                PgTxAction::None
            } else if has_and_chain {
                PgTxAction::Begin
            } else {
                PgTxAction::End
            }
        }
        "ROLLBACK" => {
            let w1 = words.get(1).map(String::as_str);
            let w2 = words.get(2).map(String::as_str);
            if w1 == Some("PREPARED")
                || w1 == Some("TO")
                || (matches!(w1, Some("WORK" | "TRANSACTION")) && w2 == Some("TO"))
            {
                PgTxAction::None
            } else if has_and_chain {
                PgTxAction::Begin
            } else {
                PgTxAction::End
            }
        }
        "ABORT" => {
            if has_and_chain {
                PgTxAction::Begin
            } else {
                PgTxAction::End
            }
        }
        _ => PgTxAction::None,
    }
}

/// Returns true when a PostgreSQL statement may return rows with typed columns worth preparing.
/// Utility/DDL/transaction control statements cannot be prepared or never return data rows.
pub(crate) fn should_prepare_pg_statement(sql: &str) -> bool {
    let s = strip_leading_pg_comments(sql);
    if s.is_empty() {
        return false;
    }
    let first: String = s
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect::<String>()
        .to_ascii_uppercase();
    !matches!(
        first.as_str(),
        "CREATE"
            | "ALTER"
            | "DROP"
            | "SET"
            | "RESET"
            | "BEGIN"
            | "START"
            | "COMMIT"
            | "END"
            | "ROLLBACK"
            | "ABORT"
            | "SAVEPOINT"
            | "RELEASE"
            | "TRUNCATE"
            | "VACUUM"
            | "ANALYZE"
            | "REINDEX"
            | "GRANT"
            | "REVOKE"
            | "COMMENT"
            | "CLUSTER"
            | "DISCARD"
            | "LOCK"
            | "LISTEN"
            | "UNLISTEN"
            | "NOTIFY"
    )
}

/// Formats a PostgreSQL column collation while preserving non-`pg_catalog` namespaces.
/// Built-in `pg_catalog` collations (including dotted names like `en_US.utf8`) stay bare,
/// while schema-qualified collations are emitted with quoted components (`"private"."casefold"`).
pub(crate) fn format_pg_column_collation(nsp: Option<&str>, name: Option<&str>) -> Option<String> {
    let name = name
        .map(str::trim)
        .filter(|c| !c.is_empty() && *c != "default")?;
    let ns = nsp
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "pg_catalog");
    match ns {
        Some(schema) => Some(format!(
            "{}.{}",
            quote_ident(Dialect::Postgres, schema),
            quote_ident(Dialect::Postgres, name)
        )),
        None => Some(name.to_owned()),
    }
}
