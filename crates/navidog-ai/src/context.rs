//! Relevance-ranked database schema context and system prompt assembly.

use std::collections::HashSet;

use navidog_core::{AiConnectionPolicy, AiMode, ConnectionConfig, Dialect};
use navidog_db::{ObjectKind, ObjectSummary, Session, TableMetadata};
use navidog_sql::extract_referenced_tables;

use crate::events::AiMentionInput;

/// Hard truncation limit for active editor SQL injected into system context.
pub const MAX_ACTIVE_SQL_CHARS: usize = 2_000;

/// Hard truncation limit for error banner text injected into system context.
pub const MAX_ERROR_CHARS: usize = 1_200;

/// Maximum number of explicit `@`-mentioned tables for which full DDL/columns are preloaded.
pub const MAX_MENTIONED_TABLES: usize = 8;

/// Inputs used to assemble the system prompt for a single turn.
pub struct PromptContextInput<'a> {
    pub mode: AiMode,
    pub connection: Option<&'a ConnectionConfig>,
    pub database: Option<&'a str>,
    pub schema: Option<&'a str>,
    pub server_version: Option<&'a str>,
    pub active_sql: Option<&'a str>,
    pub last_error: Option<&'a str>,
    pub prompt: &'a str,
    pub mentions: &'a [AiMentionInput],
    pub max_schema_tables: usize,
}

/// Ranks tables by priority:
/// 1. Explicitly `@`-mentioned tables
/// 2. Tables referenced in the current editor SQL
/// 3. Keyword overlap with the user's prompt (table name & comment)
pub fn rank_tables_for_context(
    tables: &[ObjectSummary],
    mentioned_names: &[String],
    sql_referenced: &[String],
    prompt: &str,
    max_tables: usize,
) -> (Vec<ObjectSummary>, usize) {
    if tables.is_empty() || max_tables == 0 {
        return (Vec::new(), tables.len());
    }

    let mentioned_set: HashSet<String> = mentioned_names
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let sql_ref_set: HashSet<String> = sql_referenced
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let prompt_tokens: Vec<String> = prompt
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|w| w.len() >= 2)
        .map(|w| w.to_ascii_lowercase())
        .collect();

    let mut scored: Vec<(i32, usize, &ObjectSummary)> = tables
        .iter()
        .enumerate()
        .map(|(idx, tbl)| {
            let name_lc = tbl.name.to_ascii_lowercase();
            let comment_lc = tbl
                .comment
                .as_deref()
                .unwrap_or("")
                .to_ascii_lowercase();
            let mut score = 0i32;
            if mentioned_set.contains(&name_lc) {
                score += 10_000;
            }
            if sql_ref_set.contains(&name_lc) {
                score += 1_000;
            }
            for tok in &prompt_tokens {
                if name_lc == *tok {
                    score += 200;
                } else if name_lc.contains(tok) {
                    score += 60;
                } else if !comment_lc.is_empty() && comment_lc.contains(tok) {
                    score += 25;
                }
            }
            (score, idx, tbl)
        })
        .collect();

    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    let shown_count = scored.len().min(max_tables);
    let hidden_count = scored.len().saturating_sub(shown_count);
    let selected = scored
        .into_iter()
        .take(shown_count)
        .map(|(_, _, t)| t.clone())
        .collect();
    (selected, hidden_count)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}\n... [truncated]")
    } else {
        prefix
    }
}

fn truncate_inline(text: &str, max_chars: usize) -> String {
    let clean = text.replace('\n', " ");
    let mut chars = clean.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

const MAX_COMMENT_CHARS: usize = 120;
const MAX_SCHEMA_CONTEXT_CHARS: usize = 24_000;

fn format_table_metadata(meta: &TableMetadata) -> String {
    let mut out = String::new();
    let header = match &meta.schema {
        Some(sc) => format!("{sc}.{}", meta.name),
        None => meta.name.clone(),
    };
    out.push_str(&format!("### Table `{header}`"));
    if let Some(ref comment) = meta.comment
        && !comment.is_empty()
    {
        out.push_str(&format!(" — {}", truncate_inline(comment, MAX_COMMENT_CHARS)));
    }
    out.push('\n');
    for col in &meta.columns {
        let mut flags = Vec::new();
        if col.primary_key {
            flags.push("PK");
        }
        if !col.nullable {
            flags.push("NOT NULL");
        }
        if col.auto_increment {
            flags.push("AUTO_INCREMENT");
        }
        let flag_str = if flags.is_empty() {
            String::new()
        } else {
            format!(" [{}]", flags.join(", "))
        };
        let comment_str = col
            .comment
            .as_deref()
            .filter(|c| !c.is_empty())
            .map(|c| format!(" -- {}", truncate_inline(c, MAX_COMMENT_CHARS)))
            .unwrap_or_default();
        out.push_str(&format!(
            "- `{}` {}{}{}\n",
            col.name, col.data_type, flag_str, comment_str
        ));
    }
    if !meta.indexes.is_empty() {
        let idx_summary: Vec<String> = meta
            .indexes
            .iter()
            .take(8)
            .map(|i| {
                let kind = if i.primary {
                    "PRIMARY"
                } else if i.unique {
                    "UNIQUE"
                } else {
                    "INDEX"
                };
                format!("{kind}({})", i.columns.join(", "))
            })
            .collect();
        out.push_str(&format!("Indexes: {}\n", idx_summary.join("; ")));
    }
    if !meta.foreign_keys.is_empty() {
        let fk_summary: Vec<String> = meta
            .foreign_keys
            .iter()
            .take(8)
            .map(|fk| {
                format!(
                    "({}) -> {}({})",
                    fk.columns.join(", "),
                    fk.ref_table,
                    fk.ref_columns.join(", ")
                )
            })
            .collect();
        out.push_str(&format!("Foreign Keys: {}\n", fk_summary.join("; ")));
    }
    out
}

/// Builds the complete system prompt, lazily loading bounded schema metadata from `session` when connected.
pub async fn build_system_prompt(
    input: &PromptContextInput<'_>,
    session: Option<&dyn Session>,
) -> String {
    let is_redis = input
        .connection
        .is_some_and(|c| c.dialect == Dialect::Redis);
    let mut out = String::new();
    if is_redis {
        out.push_str(
            "You are Navidog AI, an expert Redis and database assistant embedded inside the Navidog desktop workbench.\n\
             Respond clearly and concisely in the user's language. Put executable Redis CLI commands inside fenced ```redis code blocks.\n\
             Prefer non-blocking SCAN/HSCAN/SSCAN/ZSCAN over KEYS * in production.\n",
        );
    } else {
        out.push_str(
            "You are Navidog AI, an expert relational database assistant embedded inside the Navidog desktop database workbench.\n\
             Respond clearly and concisely in the user's language. Put executable SQL inside fenced ```sql code blocks.\n",
        );
    }

    match input.mode {
        AiMode::Ask => {
            out.push_str(
                "Current mode: ASK (advisory only). You do not execute SQL; generate accurate SQL, explanations, or fixes for the user.\n",
            );
        }
        AiMode::Agent => {
            out.push_str(
                "Current mode: AGENT. You may inspect schema metadata via tools and run bounded SQL queries when needed to answer the user's question accurately.\n\
                 If the user only asks you to write or optimize a SQL query without asking for live data results, provide the SQL directly instead of running unnecessary mutations.\n",
            );
        }
    }

    let Some(conn) = input.connection else {
        out.push_str(
            "\nNo active database connection is currently selected (General mode). Answer general SQL and database questions clearly.\n",
        );
        return out;
    };

    out.push_str(&format!(
        "\n## Active Database Context\n- Connection: {}\n- Dialect: {}\n",
        conn.name,
        conn.dialect.display_name()
    ));
    if let Some(ver) = input.server_version {
        out.push_str(&format!("- Server version: {ver}\n"));
    }
    if let Some(db) = input.database {
        out.push_str(&format!("- Database: {db}\n"));
    }
    if let Some(sc) = input.schema {
        out.push_str(&format!("- Schema: {sc}\n"));
    }
    if conn.ai_policy == AiConnectionPolicy::MetadataOnly {
        out.push_str(
            "- Privacy policy: METADATA ONLY. Never request or assume row data; query execution is disabled on this connection.\n",
        );
    }

    if let Some(rules) = conn.ai_rules.as_deref().map(str::trim).filter(|r| !r.is_empty()) {
        out.push_str("\n## Connection AI Rules (Always Follow)\n");
        out.push_str(rules);
        out.push('\n');
    }

    if let Some(sql) = input.active_sql.map(str::trim).filter(|s| !s.is_empty()) {
        out.push_str("\n## Current Editor SQL\n```sql\n");
        out.push_str(&truncate_chars(sql, MAX_ACTIVE_SQL_CHARS));
        out.push_str("\n```\n");
    }

    if let Some(err) = input.last_error.map(str::trim).filter(|s| !s.is_empty()) {
        out.push_str("\n## Last Execution Error\n```\n");
        out.push_str(&truncate_chars(err, MAX_ERROR_CHARS));
        out.push_str("\n```\n");
    }

    // Collect explicit `@` mentions and SQL-referenced tables.
    let mentioned_tables: Vec<&AiMentionInput> = input
        .mentions
        .iter()
        .filter(|m| m.kind == "table" || m.kind == "view")
        .take(MAX_MENTIONED_TABLES)
        .collect();
    let mentioned_names: Vec<String> = mentioned_tables.iter().map(|m| m.label.clone()).collect();
    let sql_refs = input
        .active_sql
        .map(|s| extract_referenced_tables(conn.dialect, s))
        .unwrap_or_default();

    for mention in input.mentions.iter().filter(|m| m.kind == "query") {
        if let Some(ref msql) = mention.sql
            && !msql.trim().is_empty()
        {
            out.push_str(&format!(
                "\n## Referenced Query ({})\n```sql\n{}\n```\n",
                mention.label,
                truncate_chars(msql, MAX_ACTIVE_SQL_CHARS)
            ));
        }
    }

    let Some(sess) = session else {
        out.push_str(
            "\nNote: The connection is currently disconnected, so live schema inspection is unavailable.\n",
        );
        return out;
    };

    if conn.dialect == Dialect::Redis {
        if let Ok(dbs) = sess.list_databases().await {
            let non_empty: Vec<String> = dbs
                .into_iter()
                .filter(|d| d.charset.as_deref() != Some("0 keys"))
                .take(16)
                .map(|d| format!("- `{}` ({})", d.name, d.charset.unwrap_or_default()))
                .collect();
            if !non_empty.is_empty() {
                out.push_str("\n## Redis Keyspace Summary\n");
                for line in non_empty {
                    out.push_str(&line);
                    out.push('\n');
                }
            }
        }
        return out;
    }

    // Preload detailed metadata for explicitly `@`-mentioned tables and up to 4 SQL-referenced tables.
    let mut detailed_names = HashSet::new();
    let mut detailed_blocks = Vec::new();

    for m in &mentioned_tables {
        let sc = m.schema.as_deref().or(input.schema);
        if let Ok(meta) = sess.describe_table(input.database, sc, &m.label).await {
            detailed_names.insert(m.label.to_ascii_lowercase());
            detailed_blocks.push(format_table_metadata(&meta));
        }
    }
    for tbl in sql_refs.iter().take(4) {
        if detailed_names.contains(&tbl.to_ascii_lowercase()) {
            continue;
        }
        if let Ok(meta) = sess.describe_table(input.database, input.schema, tbl).await {
            detailed_names.insert(tbl.to_ascii_lowercase());
            detailed_blocks.push(format_table_metadata(&meta));
        }
    }

    let mut remaining_schema_budget = MAX_SCHEMA_CONTEXT_CHARS;
    let mut omitted_detailed = 0usize;

    if !detailed_blocks.is_empty() {
        out.push_str("\n## Detailed Referenced Tables\n");
        for block in detailed_blocks {
            let cost = block.chars().count();
            if cost <= remaining_schema_budget {
                out.push_str(&block);
                remaining_schema_budget -= cost;
            } else {
                omitted_detailed += 1;
            }
        }
        if omitted_detailed > 0 {
            out.push_str(&format!(
                "... ({omitted_detailed} detailed table definitions omitted due to context budget; use `describe_table` to inspect them)\n"
            ));
        }
    }

    // List tables (and views) for compact schema summary capped at `max_schema_tables` and shared text budget.
    let mut all_objects = sess
        .list_objects(input.database, input.schema, ObjectKind::Table)
        .await
        .unwrap_or_default();
    if let Ok(views) = sess
        .list_objects(input.database, input.schema, ObjectKind::View)
        .await
    {
        all_objects.extend(views);
    }

    let (ranked, mut hidden) = rank_tables_for_context(
        &all_objects,
        &mentioned_names,
        &sql_refs,
        input.prompt,
        input.max_schema_tables,
    );

    if !ranked.is_empty() {
        let mut lines = Vec::new();
        for tbl in &ranked {
            let kind_tag = if tbl.kind == ObjectKind::View {
                " [VIEW]"
            } else {
                ""
            };
            let rows_tag = tbl
                .row_count
                .map(|r| format!(" (~{r} rows)"))
                .unwrap_or_default();
            let comment_tag = tbl
                .comment
                .as_deref()
                .filter(|c| !c.is_empty())
                .map(|c| format!(" — {}", truncate_inline(c, MAX_COMMENT_CHARS)))
                .unwrap_or_default();
            let line = format!("- `{}`{}{}{}\n", tbl.name, kind_tag, rows_tag, comment_tag);
            let cost = line.chars().count();
            if cost <= remaining_schema_budget {
                remaining_schema_budget -= cost;
                lines.push(line);
            } else {
                hidden += 1;
            }
        }
        out.push_str(&format!(
            "\n## Available Tables & Views (showing {} of {})\n",
            lines.len(),
            all_objects.len()
        ));
        for line in lines {
            out.push_str(&line);
        }
        if hidden > 0 {
            out.push_str(&format!(
                "... and {hidden} more tables not shown. Do NOT guess unseen table or column names; use `list_tables` / `describe_table` tools or ask the user to `@mention` them.\n"
            ));
        }
    } else if conn.dialect == Dialect::Postgres && input.schema.is_none() {
        out.push_str("\nNo tables listed in default scope; use `list_tables` with a schema if needed.\n");
    }

    out
}
