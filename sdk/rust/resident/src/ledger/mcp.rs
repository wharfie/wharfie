//! Caller attribution must survive worker restart, including when an older
//! v4 executable scans the same requests during rollback.
use super::normalize_payload;
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Map, Value, json};
use wharfie_app::host::{decode, encode, logical_id, tool_name};

const MAX_CLIENT_BYTES: usize = 4096;

pub(crate) fn reserved(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.contains_key("__proto__") || map.values().any(reserved),
        Value::Array(items) => items.iter().any(reserved),
        _ => false,
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct McpCaller {
    tool: String,
    client: Map<String, Value>,
}

impl McpCaller {
    pub(crate) const MAX_KEYS: usize = 16;

    pub(crate) fn new(tool: &str, mut selected: Value) -> Result<Self> {
        ensure!(tool_name(tool), "invalid MCP tool name");
        normalize_payload(&mut selected)?;
        ensure!(!reserved(&selected), "reserved key in MCP metadata");
        ensure!(
            encode(&selected).is_some_and(|bytes| bytes.len() <= MAX_CLIENT_BYTES),
            "oversized MCP metadata"
        );
        let Value::Object(client) = selected else {
            anyhow::bail!("invalid MCP metadata")
        };
        ensure!(client.len() <= Self::MAX_KEYS, "too many MCP metadata keys");
        Ok(Self {
            tool: tool.to_owned(),
            client,
        })
    }

    pub(crate) fn metadata(&self) -> Value {
        let mut caller = json!({"mcpTool": self.tool});
        if !self.client.is_empty() {
            caller["mcpClient"] = Value::Object(self.client.clone());
        }
        caller
    }

    pub(super) fn load(db: &Connection, name: &str) -> Result<Option<Self>> {
        // The name is only a lookup hint. An operator choosing an mcp- name
        // cannot supply attribution. Older stores may lack any of the tables.
        if !name.starts_with("mcp-") {
            return Ok(None);
        }
        let find = |table: &str, column: &str| -> Result<Option<String>> {
            if !db.table_exists(Some("main"), table)? {
                return Ok(None);
            }
            let query = format!("SELECT {column} FROM {table} WHERE name=?1");
            let value = db.query_row(&query, [name], |r| r.get(0)).optional()?;
            Ok(value.flatten())
        };
        let (tool, client) = if let Some(tool) = find("mcp_starts", "tool")? {
            (tool, find("mcp_client_metadata", "metadata")?)
        } else if let Some(tool) = find("mcp_named_starts", "tool")? {
            (tool, find("mcp_named_starts", "metadata")?)
        } else {
            return Ok(None);
        };
        let selected = match client {
            Some(text) => decode(text.as_bytes())
                .filter(|v| v.as_object().is_some_and(|m| !m.is_empty()))
                .context("invalid MCP metadata")?,
            None => json!({}),
        };
        Self::new(&tool, selected).map(Some)
    }

    pub(super) fn save(&self, db: &Connection, name: &str) -> Result<()> {
        ensure!(name.starts_with("mcp-"), "invalid MCP run name");
        // Older v4 executables accept only a logical ID in mcp_starts. Another
        // name there would stop them from listing or pruning any run after a
        // rollback. They ignore this table, and it follows the run they delete.
        if !logical_id(&self.tool) {
            db.execute_batch(
                "CREATE TABLE IF NOT EXISTS mcp_named_starts (
                    name TEXT PRIMARY KEY REFERENCES runs(name) ON DELETE CASCADE,
                    tool TEXT NOT NULL, metadata TEXT
                ) STRICT;",
            )?;
            let client = (!self.client.is_empty())
                .then(|| serde_json::to_string(&self.client))
                .transpose()?;
            db.execute(
                "INSERT INTO mcp_named_starts(name, tool, metadata) VALUES (?1, ?2, ?3)",
                params![name, self.tool, client],
            )?;
            return Ok(());
        }
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS mcp_starts (
                name TEXT PRIMARY KEY REFERENCES runs(name), tool TEXT NOT NULL
            ) STRICT;",
        )?;
        db.execute(
            "INSERT INTO mcp_starts(name, tool) VALUES (?1, ?2)",
            params![name, self.tool],
        )?;
        if !self.client.is_empty() {
            db.execute_batch(
                "CREATE TABLE IF NOT EXISTS mcp_client_metadata (
                    name TEXT PRIMARY KEY REFERENCES mcp_starts(name), metadata TEXT NOT NULL
                ) STRICT;",
            )?;
            db.execute(
                "INSERT INTO mcp_client_metadata(name, metadata) VALUES (?1, ?2)",
                params![name, serde_json::to_string(&self.client)?],
            )?;
        }
        Ok(())
    }
}
