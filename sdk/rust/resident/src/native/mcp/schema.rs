//! One independent, offline JSON Schema resource per public tool. Like
//! mcp-input-schema.js, index only schema positions, never annotation data.
use super::super::triggers::present;
use crate::ledger::McpCaller;
pub(super) use crate::ledger::mcp::reserved;
use anyhow::{Context, Result, bail, ensure};
use jsonschema::Validator;
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    iter,
    ops::RangeInclusive,
};
use wharfie_app::host::{TOOL_NAME_RULE, encode, logical_id, public_text, tool_name};

const MAX_INSTRUCTIONS: usize = 8 * 1024;
const HINTS: [&str; 4] = [
    "readOnlyHint",
    "destructiveHint",
    "idempotentHint",
    "openWorldHint",
];

#[derive(Deserialize)]
#[serde(try_from = "Value")]
pub(crate) struct Tools {
    pub tools: BTreeMap<String, Tool>,
    pub instructions: Option<String>,
    /// Calls that may run at once, each on a thread of its own.
    pub concurrency: usize,
    /// Calls beyond those that may wait for one to finish.
    pub queue: usize,
}

pub(crate) struct Tool {
    pub target: Target,
    pub public: Value,
    pub validator: Validator,
    pub public_errors: BTreeMap<String, String>,
    /// Whether this in-process handler may admit runtime jobs.
    pub jobs: bool,
    caller_metadata: Vec<String>,
}

impl Tool {
    // Only project application keys. Protocol metadata belongs to the wire
    // layer and must never become part of a workflow's retained caller.
    pub(super) fn caller(&self, name: &str, meta: Option<&Value>) -> Result<McpCaller> {
        let mut selected = json!({});
        if !self.caller_metadata.is_empty()
            && let Some(meta) = meta
        {
            let fields = meta.as_object().context("expected metadata object")?;
            for key in &self.caller_metadata {
                if let Some(value) = fields.get(key) {
                    selected[key] = value.clone();
                }
            }
        }
        McpCaller::new(name, selected)
    }
}

pub(crate) enum Target {
    Activity(String),
    Workflow(String),
    InProcess,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Declaration {
    description: String,
    input_schema: Value,
    #[serde(default, deserialize_with = "present")]
    title: Option<String>,
    #[serde(default, deserialize_with = "present")]
    annotations: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    activity: Option<String>,
    #[serde(default, deserialize_with = "present")]
    workflow: Option<String>,
    #[serde(default, deserialize_with = "present")]
    in_process: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    jobs: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    public_errors: Option<BTreeMap<String, String>>,
    #[serde(default)]
    caller_metadata: Vec<String>,
}

fn client_key(key: &str) -> bool {
    let Some((prefix, name)) = key.split_once('/') else {
        return false;
    };
    key.len() <= 128
        && prefix.split('.').all(|part| {
            !part.is_empty()
                && !part.eq_ignore_ascii_case("mcp")
                && !part.eq_ignore_ascii_case("modelcontextprotocol")
                && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && !name.is_empty()
        && name != "__proto__"
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        && !secret_name(name)
        && !secret_name(key)
}

// Name the field and its range, but never quote what the manifest holds.
fn limit(
    section: &Map<String, Value>,
    field: &str,
    range: RangeInclusive<u64>,
    default: usize,
) -> Result<usize> {
    let Some(value) = section.get(field) else {
        return Ok(default);
    };
    let (min, max) = (range.start(), range.end());
    let value = value.as_u64().filter(|n| range.contains(n));
    let value =
        value.with_context(|| format!("mcp.{field} must be a whole number from {min} to {max}"))?;
    Ok(value.try_into()?)
}

fn instructions(section: &Map<String, Value>) -> Result<Option<String>> {
    let Some(value) = section.get("instructions") else {
        return Ok(None);
    };
    let text = value.as_str().filter(|text| {
        (1..=MAX_INSTRUCTIONS).contains(&text.len())
            && text.trim() == *text
            && !text.contains(|c: char| c.is_control() && !matches!(c, '\n' | '\t'))
    });
    let text = text.with_context(|| {
        format!(
            "mcp.instructions must be 1 to {MAX_INSTRUCTIONS} bytes of trimmed text, with no control characters except newlines and tabs"
        )
    })?;
    // Unlike a one-line field, prose can hide credentials on a later line or
    // in a later URL. Don't use anyhow's context: serde keeps only one level.
    for (i, line) in text.lines().enumerate() {
        for part in iter::once(line).chain(line.split_whitespace()) {
            check_public(&part.into())
                .map_err(|e| anyhow::anyhow!("mcp.instructions line {}: {e}", i + 1))?;
        }
    }
    Ok(Some(text.to_owned()))
}

// What this tool claims about itself. Clients must not trust these hints, and
// neither does the resident: they select no execution policy.
fn check_annotations(value: &Value) -> Result<()> {
    let expected = || {
        format!(
            "expected only true or false for {} in annotations",
            HINTS.join(", ")
        )
    };
    let hints = value.as_object().with_context(expected)?;
    ensure!(
        hints
            .iter()
            .all(|(hint, value)| HINTS.contains(&hint.as_str()) && value.is_boolean()),
        expected()
    );
    Ok(())
}

impl TryFrom<Value> for Tools {
    type Error = anyhow::Error;

    fn try_from(value: Value) -> Result<Self> {
        let section = value.as_object().context("expected mcp object")?;
        for field in section.keys() {
            ensure!(
                matches!(
                    field.as_str(),
                    "tools" | "instructions" | "concurrency" | "queue"
                ),
                "unknown field mcp.{field}: expected tools, instructions, concurrency or queue"
            );
        }
        let declarations = value["tools"]
            .as_object()
            .context("expected mcp.tools object")?;
        ensure!(
            (1..=64).contains(&declarations.len()),
            "expected 1 to 64 MCP tools"
        );
        ensure!(encode(&value).is_some(), "mcp exceeds 1 MiB");
        ensure!(!reserved(&value), "reserved __proto__ in MCP declaration");
        let instructions = instructions(section)?;
        let concurrency = limit(section, "concurrency", 1..=32, 8)?;
        let queue = limit(section, "queue", 0..=256, 64)?;
        let mut tools = BTreeMap::new();
        for (name, raw) in declarations {
            ensure!(
                tool_name(name),
                "invalid MCP tool name {name:?}: {TOOL_NAME_RULE}"
            );
            ensure!(
                !secret_name(name),
                "the MCP tool name {name} looks like a secret: use another word"
            );
            let fields = raw
                .as_object()
                .with_context(|| format!("tool {name}: expected an object"))?;
            for (field, value) in fields {
                ensure!(!secret_name(field), "tool {name}: secret-like MCP field");
                // Codes such as `token-expired` are private identifiers.
                // Only messages are public. Keep checking all schema keys.
                if field == "publicErrors"
                    && let Value::Object(messages) = value
                {
                    messages.values().try_for_each(check_public)
                } else {
                    check_public(value)
                }
                .map_err(|error| anyhow::anyhow!("tool {name}: {error}"))?;
            }
            let declaration: Declaration = serde_json::from_value(raw.clone())
                .map_err(|error| anyhow::anyhow!("tool {name}: {error}"))?;
            let Declaration {
                description,
                input_schema,
                title,
                annotations,
                activity,
                workflow,
                in_process,
                jobs,
                public_errors,
                caller_metadata,
            } = declaration;
            ensure!(
                !description.is_empty() && description.trim() == description,
                "tool {name}: expected a nonempty, trimmed description"
            );
            ensure!(
                title.as_deref().is_none_or(public_text),
                "tool {name}: expected a title of 1 to 512 bytes of trimmed text without control characters"
            );
            if let Some(hints) = &annotations {
                check_annotations(hints)
                    .map_err(|error| anyhow::anyhow!("tool {name}: {error}"))?;
            }
            let target = match (activity, workflow, in_process) {
                (Some(id), None, None) if logical_id(&id) => Target::Activity(id),
                (None, Some(id), None) if logical_id(&id) => Target::Workflow(id),
                (None, None, Some(true)) => Target::InProcess,
                _ => bail!("tool {name}: expected one activity, workflow or inProcess: true"),
            };
            ensure!(
                jobs.is_none_or(|jobs| jobs && matches!(target, Target::InProcess)),
                "tool {name}: only an inProcess tool can declare jobs: true"
            );
            if let Some(messages) = &public_errors {
                ensure!(
                    matches!(target, Target::Activity(_) | Target::InProcess)
                        && (1..=32).contains(&messages.len())
                        && messages
                            .iter()
                            .all(|(code, message)| logical_id(code) && public_text(message)),
                    "tool {name}: expected 1 to 32 publicErrors with constant messages on an immediate tool"
                );
            }
            ensure!(
                caller_metadata.len() <= McpCaller::MAX_KEYS
                    && caller_metadata.iter().all(|key| client_key(key))
                    && caller_metadata.iter().collect::<BTreeSet<_>>().len()
                        == caller_metadata.len(),
                "tool {name}: expected at most 16 distinct application keys in callerMetadata"
            );
            let validator =
                compile(&input_schema).map_err(|error| anyhow::anyhow!("tool {name}: {error}"))?;
            let mut public =
                json!({"name":name, "description":description, "inputSchema":input_schema});
            if let Some(title) = title {
                public["title"] = title.into();
            }
            if let Some(hints) = annotations {
                public["annotations"] = hints;
            }
            tools.insert(
                name.clone(),
                Tool {
                    target,
                    public,
                    validator,
                    public_errors: public_errors.unwrap_or_default(),
                    jobs: jobs.is_some(),
                    caller_metadata,
                },
            );
        }
        Ok(Self {
            tools,
            instructions,
            concurrency,
            queue,
        })
    }
}

// Discovery is public to the client. As in manifest-security.js, catch
// secret-like property names, including compounds such as `pageToken`.
pub(super) fn secret_name(key: &str) -> bool {
    let mut name = String::new();
    let mut lower = false;
    for c in key.chars() {
        if !c.is_ascii_alphanumeric() || (lower && c.is_ascii_uppercase()) {
            name.push('_');
        }
        if c.is_ascii_alphanumeric() {
            name.push(c.to_ascii_lowercase());
        }
        lower = c.is_ascii_lowercase() || c.is_ascii_digit();
    }
    let parts: Vec<_> = name.split('_').filter(|s| !s.is_empty()).collect();
    matches!(
        parts.join("_").as_str(),
        "access_key"
            | "api_key"
            | "api_key_value"
            | "auth"
            | "bearer"
            | "client_key"
            | "connection_string"
            | "dsn"
            | "private_key"
    ) || parts.iter().any(|s| {
        matches!(
            *s,
            "authorization"
                | "certificate"
                | "cookie"
                | "credential"
                | "credentials"
                | "passwd"
                | "password"
                | "secret"
                | "token"
        )
    })
}

fn check_public(value: &Value) -> Result<()> {
    match value {
        Value::Array(items) => items.iter().try_for_each(check_public)?,
        Value::Object(fields) => {
            for (key, v) in fields {
                ensure!(!secret_name(key), "secret-like MCP field");
                check_public(v)?;
            }
        }
        Value::String(text) => {
            let text = text.trim();
            let auth = text
                .split_once(':')
                .filter(|(header, _)| header.trim_end().eq_ignore_ascii_case("authorization"))
                .map_or(text, |(_, value)| value.trim_start());
            let credentials = auth
                .split_once(char::is_whitespace)
                .is_some_and(|(kind, _)| {
                    kind.eq_ignore_ascii_case("basic") || kind.eq_ignore_ascii_case("bearer")
                });
            // Preserve case until secret_name has split camelCase fields.
            let url_credentials = text.split_once("://").is_some_and(|(_, rest)| {
                rest.split(['/', '?', '#'])
                    .next()
                    .is_some_and(|s| s.contains('@'))
                    || rest
                        .split('#')
                        .next()
                        .unwrap_or_default()
                        .split_once('?')
                        .is_some_and(|(_, query)| {
                            query.split('&').any(|pair| {
                                secret_name(
                                    &percent_decode_str(pair.split('=').next().unwrap_or_default())
                                        .decode_utf8_lossy(),
                                )
                            })
                        })
            });
            ensure!(
                !credentials && !text.contains("PRIVATE KEY-----") && !url_credentials,
                "inline credentials in MCP declaration"
            );
        }
        _ => {}
    }
    Ok(())
}

type Edges = BTreeMap<String, Vec<String>>;

fn index(schema: &Value, path: String, edges: &mut Edges) -> Result<()> {
    let mut next = Vec::new();
    if let Value::Object(fields) = schema {
        for (keyword, value) in fields {
            let child = format!("{path}/{keyword}");
            match keyword.as_str() {
                "$schema"
                    if path == "#" && value == "https://json-schema.org/draft/2020-12/schema" => {}
                "$id" if path == "#" => {}
                "$ref" => {
                    let reference = value.as_str().context("invalid $ref")?;
                    ensure!(
                        reference == "#" || reference.starts_with("#/"),
                        "expected a local schema pointer"
                    );
                    // The validator decodes the fragment before splitting;
                    // Ajv splits first. Require the unambiguous JSON Pointer
                    // spelling (~1) for a slash inside a property name.
                    let pointer = percent_decode_str(reference).decode_utf8()?;
                    ensure!(
                        pointer.matches('/').count() == reference.matches('/').count(),
                        "use ~1 for a slash in a schema pointer"
                    );
                    next.push(pointer.into_owned());
                }
                "not"
                | "if"
                | "then"
                | "else"
                | "items"
                | "contains"
                | "propertyNames"
                | "additionalProperties"
                | "unevaluatedProperties"
                | "unevaluatedItems"
                | "contentSchema" => {
                    if matches!(keyword.as_str(), "not" | "if" | "then" | "else") {
                        next.push(child.clone());
                    }
                    index(value, child, edges)?;
                }
                "allOf" | "anyOf" | "oneOf" | "prefixItems" => {
                    for (i, item) in value
                        .as_array()
                        .context("expected schema array")?
                        .iter()
                        .enumerate()
                    {
                        let token = format!("{child}/{i}");
                        if keyword != "prefixItems" {
                            next.push(token.clone());
                        }
                        index(item, token, edges)?;
                    }
                }
                "$defs" | "definitions" | "properties" | "patternProperties"
                | "dependentSchemas" => {
                    for (key, item) in value.as_object().context("expected schema map")? {
                        let key = key.replace('~', "~0").replace('/', "~1");
                        let token = format!("{child}/{key}");
                        if keyword == "dependentSchemas" {
                            next.push(token.clone());
                        }
                        index(item, token, edges)?;
                    }
                }
                "$comment" | "$anchor" | "title" | "description" | "default" | "examples"
                | "readOnly" | "writeOnly" | "deprecated" | "type" | "enum" | "const"
                | "multipleOf" | "maximum" | "exclusiveMaximum" | "minimum"
                | "exclusiveMinimum" | "maxLength" | "minLength" | "pattern" | "maxItems"
                | "minItems" | "uniqueItems" | "maxContains" | "minContains" | "maxProperties"
                | "minProperties" | "required" | "dependentRequired" | "contentEncoding"
                | "contentMediaType" => {}
                _ => bail!("unsupported schema keyword {keyword}"),
            }
        }
    } else {
        ensure!(schema.is_boolean(), "expected a schema");
    }
    edges.insert(path, next);
    Ok(())
}

// A recursive reference is safe only after descending into child input.
fn visit<'a>(
    path: &'a str,
    edges: &'a Edges,
    visiting: &mut BTreeSet<&'a str>,
    done: &mut BTreeSet<&'a str>,
) -> Result<()> {
    if done.contains(path) {
        return Ok(());
    }
    ensure!(
        visiting.len() < 128 && visiting.insert(path),
        "cyclic or too deep schema reference"
    );
    for child in edges.get(path).context("missing local schema reference")? {
        visit(child, edges, visiting, done)?;
    }
    visiting.remove(path);
    done.insert(path);
    Ok(())
}

fn compile(schema: &Value) -> Result<Validator> {
    ensure!(
        schema["type"] == "object" && encode(schema).is_some_and(|b| b.len() <= 64 * 1024),
        "expected a JSON Schema object of at most 64 KiB"
    );
    let mut edges = Edges::new();
    index(schema, "#".into(), &mut edges)?;
    let mut done = BTreeSet::new();
    for path in edges.keys() {
        visit(path, &edges, &mut BTreeSet::new(), &mut done)?;
    }
    jsonschema::draft202012::options()
        .build(schema)
        .map_err(|_| anyhow::anyhow!("invalid JSON Schema 2020-12"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_policy_is_checked_before_discovery() {
        let parse = |policy: Value| {
            let mut tool = json!({"description":"Read", "inputSchema":{"type":"object"}});
            tool.as_object_mut()
                .unwrap()
                .extend(policy.as_object().unwrap().clone());
            Tools::try_from(json!({"tools":{"read":tool}}))
        };
        for errors in [
            Value::Null,
            json!({}),
            json!({"Bad code":"Retry."}),
            json!({"bad":false}),
            json!({"bad":" "}),
            json!({"bad":"\nRetry."}),
            json!({"bad":"a\u{1b}b"}),
            json!({"bad":"é".repeat(257)}),
            json!({"bad":"Bearer sentinel"}),
            json!(
                (0..33)
                    .map(|i| (format!("e{i}"), "Retry."))
                    .collect::<BTreeMap<_, _>>()
            ),
        ] {
            assert!(parse(json!({"activity":"a","publicErrors":errors})).is_err());
        }
        assert!(parse(json!({"workflow":"w","publicErrors":{"bad":"Retry."}})).is_err());
        let jobs = parse(json!({"inProcess":true,"jobs":true})).unwrap();
        assert!(jobs.tools["read"].jobs);
        assert!(jobs.tools["read"].public.get("jobs").is_none());
        assert!(!parse(json!({"inProcess":true})).unwrap().tools["read"].jobs);
        for bad in [
            json!({"inProcess":true,"jobs":false}),
            json!({"inProcess":true,"jobs":null}),
            json!({"activity":"a","jobs":true}),
            json!({"workflow":"w","jobs":true}),
        ] {
            assert!(parse(bad).is_err());
        }
        let policy = json!({"activity":"a","publicErrors":{"token-expired":"Sign in again."}});
        let parsed = parse(policy).unwrap();
        assert_eq!(
            parsed.tools["read"].public,
            json!({"name":"read","description":"Read","inputSchema":{"type":"object"}})
        );
        assert!(
            parse(json!({"activity":"a","publicErrors":{"token-expired":"Bearer sentinel"}}))
                .is_err()
        );
        assert!(
            parse(json!({"activity":"a","inputSchema":{
                "type":"object","properties":{"publicErrors":{"properties":{"token":{}}}}
            }}))
            .is_err()
        );
        for keys in [
            Value::Null,
            json!("com.example/tenant"),
            json!(["com.example/tenant", "com.example/tenant"]),
            json!(["com.example/*"]),
            json!(["com.example/apiKey"]),
            json!(["com.example/__proto__"]),
            json!(["mcpTool"]),
            json!(["progressToken"]),
            json!(["io.modelcontextprotocol/protocolVersion"]),
            json!(["mcp.dev/version"]),
            json!([format!("com.example/{}", "a".repeat(128))]),
            json!(
                (0..17)
                    .map(|i| format!("com.example/key{i}"))
                    .collect::<Vec<_>>()
            ),
        ] {
            assert!(parse(json!({"activity":"a","callerMetadata":keys})).is_err());
        }
    }

    fn refusal(section: Value) -> String {
        match Tools::try_from(section.clone()) {
            Ok(_) => panic!("accepted {section}"),
            Err(error) => error.to_string(),
        }
    }

    #[test]
    fn a_tool_name_follows_the_protocol_and_a_refusal_explains_itself() -> Result<()> {
        let tool = json!({"description":"Read","inputSchema":{"type":"object"},"activity":"a"});
        let longest = "a".repeat(128);
        for name in ["get_item", "Repo.Search-v2", "_", "7", &longest] {
            let tools = Tools::try_from(json!({"tools":{name:tool}}))?;
            assert_eq!(tools.tools[name].public["name"], name);
            // The name must survive an actual call too, not only discovery.
            assert_eq!(
                tools.tools[name].caller(name, None)?.metadata(),
                json!({"mcpTool":name})
            );
        }
        for name in ["", "a b", "a/b", "é", "a\nb", &"a".repeat(129)] {
            assert_eq!(
                refusal(json!({"tools":{name:tool}})),
                format!("invalid MCP tool name {name:?}: {TOOL_NAME_RULE}")
            );
        }
        for name in ["get_token", "apiKey", "read.password"] {
            assert_eq!(
                refusal(json!({"tools":{name:tool}})),
                format!("the MCP tool name {name} looks like a secret: use another word")
            );
        }
        let mut unknown = tool;
        unknown["destructive"] = json!(true);
        let refused = refusal(json!({"tools":{"get_item":unknown}}));
        assert!(refused.starts_with("tool get_item: unknown field `destructive`"));
        Ok(())
    }

    #[test]
    fn limits_and_instructions_are_bounded_and_never_quoted_in_a_refusal() -> Result<()> {
        let section = |field: &str, value: Value| {
            let tool = json!({"description":"Read","inputSchema":{"type":"object"},"activity":"a"});
            json!({"tools":{"read":tool}, field:value})
        };
        let plain = Tools::try_from(section("queue", json!(0)))?;
        assert_eq!((plain.concurrency, plain.queue), (8, 0));
        let plain = Tools::try_from(section("concurrency", json!(32)))?;
        assert_eq!((plain.concurrency, plain.queue), (32, 64));
        assert_eq!(plain.instructions, None);
        for (field, range, outside) in [
            (
                "concurrency",
                "a whole number from 1 to 32",
                [json!(0), json!(33)],
            ),
            (
                "queue",
                "a whole number from 0 to 256",
                [json!(-1), json!(257)],
            ),
        ] {
            for bad in outside
                .into_iter()
                .chain([Value::Null, json!(1.5), json!("private")])
            {
                assert_eq!(
                    refusal(section(field, bad)),
                    format!("mcp.{field} must be {range}")
                );
            }
        }
        let longest = "é".repeat(MAX_INSTRUCTIONS / 2);
        for text in [
            "Search first.\n\n\t- Then read: https://example.org/a?q=1",
            &longest,
        ] {
            let tools = Tools::try_from(section("instructions", json!(text)))?;
            assert_eq!(tools.instructions.as_deref(), Some(text));
        }
        for bad in [
            Value::Null,
            json!(["private"]),
            json!(""),
            json!(" private"),
            json!("private\u{1b}[2J"),
            json!(format!("{longest}a")),
            json!("Bearer private"),
            json!("Search first.\n  Authorization: Bearer private"),
            json!("See https://example.org or https://user:private@example.org."),
            json!("See https://example.org/?q=1 or https://example.org/?apiKey=private"),
            json!("Read this.\n-----BEGIN PRIVATE KEY-----"),
        ] {
            let refused = refusal(section("instructions", bad));
            assert!(refused.starts_with("mcp.instructions"), "{refused}");
            assert!(!refused.contains("private"), "{refused}");
        }
        let refused = refusal(section("instruction", json!("private")));
        assert!(refused.starts_with("unknown field mcp.instruction:"));
        Ok(())
    }

    #[test]
    fn a_title_and_known_boolean_hints_are_public() -> Result<()> {
        let section = |field: &str, value: Value| {
            let mut tool =
                json!({"description":"Read","inputSchema":{"type":"object"},"activity":"a"});
            tool[field] = value;
            json!({"tools":{"read":tool}})
        };
        let hints = json!({
            "readOnlyHint":false, "destructiveHint":true,
            "idempotentHint":false, "openWorldHint":true
        });
        for (field, value) in [
            ("title", json!("Lire un élément")),
            ("annotations", hints),
            ("annotations", json!({"readOnlyHint":true})),
        ] {
            let tools = Tools::try_from(section(field, value.clone()))?;
            assert_eq!(tools.tools["read"].public[field], value);
        }
        for (field, bad) in [
            ("title", Value::Null),
            ("title", json!("")),
            ("title", json!(" Read")),
            ("title", json!("Read\nprivate")),
            ("title", json!("Bearer private")),
            ("title", json!("a".repeat(513))),
            ("annotations", Value::Null),
            ("annotations", json!([true])),
            ("annotations", json!({"readOnlyHint":null})),
            ("annotations", json!({"readOnlyHint":"private"})),
            ("annotations", json!({"title":"private"})),
            ("annotations", json!({"read_only_hint":true})),
            ("annotations", json!({"apiToken":"private"})),
        ] {
            let refused = refusal(section(field, bad));
            assert!(refused.starts_with("tool read: "), "{refused}");
            assert!(!refused.contains("private"), "{refused}");
        }
        Ok(())
    }

    #[test]
    fn metadata_is_an_exact_per_tool_projection_with_an_encoded_limit() -> Result<()> {
        let plain = json!({"description":"Read","inputSchema":{"type":"object"},"activity":"a"});
        let mut selected = plain.clone();
        selected["callerMetadata"] = json!(["ai.opencode/sessionID", "com.example/tenant"]);
        let tools = Tools::try_from(json!({"tools":{"plain":plain,"selected":selected}}))?;
        let tool = &tools.tools["selected"];
        let meta = json!({
            "mcpTool":"forged", "mcpClient":{"injected":true}, "progressToken":"ignored",
            "ai.opencode/sessionID":"ses_example", "ai.opencode/sessionId":"other",
            "com.example/tenant":{"ids":[1.0, true]}, "com.example/other":"x".repeat(5000)
        });
        assert_eq!(
            tool.caller("selected", Some(&meta))?.metadata(),
            json!({"mcpTool":"selected","mcpClient":{
                "ai.opencode/sessionID":"ses_example", "com.example/tenant":{"ids":[1, true]}
            }})
        );
        assert_eq!(
            tools.tools["plain"]
                .caller("plain", Some(&meta))?
                .metadata(),
            json!({"mcpTool":"plain"})
        );
        for missing in [None, Some(&json!({"mcpTool":"forged"}))] {
            assert_eq!(
                tool.caller("selected", missing)?.metadata(),
                json!({"mcpTool":"selected"})
            );
        }
        let mut nested = json!(true);
        for _ in 0..64 {
            nested = json!([nested]);
        }
        for bad in [
            Value::Null,
            json!([]),
            json!({"com.example/tenant":[{"__proto__":true}]}),
            json!({"com.example/tenant":nested}),
            json!({"com.example/tenant":"\n".repeat(2048)}),
            json!({"ai.opencode/sessionID":"a".repeat(2048),"com.example/tenant":"b".repeat(2048)}),
        ] {
            assert!(tool.caller("selected", Some(&bad)).is_err());
        }
        Ok(())
    }

    #[test]
    fn local_recursion_descends_and_each_tool_owns_its_references() -> Result<()> {
        let schema = |kind| {
            json!({
                "type":"object","$id":"https://example.org/shared",
                "$defs":{"a/b":{"type":kind},"forbidden":false},
                "properties":{
                    "child":{"$ref":"#"}, "$ref":{"$ref":"#/$defs/a~1b"},
                    "blocked":{"$ref":"#/$defs/forbidden"}
                },
                "additionalProperties":false
            })
        };
        let integer = compile(&schema("integer"))?;
        let string = compile(&schema("string"))?;
        let text = json!({"child":{"$ref":"3"}});
        assert!(string.is_valid(&text));
        assert!(!integer.is_valid(&text));
        assert!(integer.is_valid(&json!({"child":{"$ref":3}})));
        assert!(!integer.is_valid(&json!({"blocked":null})));
        assert!(!string.is_valid(&json!({"child":{"extra":true}})));
        let mut nested = json!({"$ref":1});
        for _ in 1..64 {
            nested = json!({"child":nested});
        }
        assert!(integer.validate(&nested).is_ok());
        assert!(string.validate(&nested).is_err());
        Ok(())
    }

    #[test]
    fn invalid_or_nonlocal_schemas_fail_before_discovery() {
        for schema in [
            json!({"type":"array"}),
            json!({"type":"object","required":true}),
            json!({"type":"object","propeties":{}}),
            json!({"type":"object","$ref":"file:///tmp/schema"}),
            json!({"type":"object","$ref":"https://example.org/missing"}),
            json!({"type":"object","$defs":{"unused":{"$async":false}}}),
            json!({"type":"object","$defs":{"a":{"$id":"nested"}}}),
            json!({"type":"object","const":{},"$ref":"#/const"}),
            json!({"type":"object","$ref":"#/properties","properties":{}}),
            json!({"type":"object","$defs":{"a/b":false},"$ref":"#/$defs/a%2Fb"}),
            json!({"type":"object","$ref":"#"}),
            json!({"type":"object","allOf":[{"$ref":"#"}]}),
            json!({"type":"object","dependentSchemas":{"key":{"$ref":"#"}}}),
            json!({"type":"object","$defs":{"loop":{"anyOf":[{"$ref":"#/$defs/loop"}]}}}),
            json!({"type":"object","properties":{"text":{"type":"string","pattern":"["}}}),
            json!({"type":"object","properties":{"text":{"type":"string","format":"email"}}}),
            json!({"type":"object","description":"a".repeat(64 * 1024)}),
        ] {
            assert!(compile(&schema).is_err(), "accepted {schema}");
        }
    }
}
