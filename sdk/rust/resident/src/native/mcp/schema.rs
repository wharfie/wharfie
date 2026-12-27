//! One independent, offline JSON Schema resource per public tool. Like
//! mcp-input-schema.js, index only schema positions, never annotation data.
use super::super::triggers::present;
use anyhow::{Context, Result, bail, ensure};
use jsonschema::Validator;
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use wharfie_app::host::{encode, logical_id};

#[derive(Deserialize)]
#[serde(try_from = "Value")]
pub(crate) struct Tools {
    pub tools: BTreeMap<String, Tool>,
}

pub(crate) struct Tool {
    pub target: Target,
    pub public: Value,
    pub validator: Validator,
}

pub(crate) enum Target {
    Activity(String),
    Workflow(String),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Declaration {
    description: String,
    input_schema: Value,
    #[serde(default, deserialize_with = "present")]
    activity: Option<String>,
    #[serde(default, deserialize_with = "present")]
    workflow: Option<String>,
}

impl TryFrom<Value> for Tools {
    type Error = anyhow::Error;

    fn try_from(value: Value) -> Result<Self> {
        let section = value.as_object().context("expected mcp object")?;
        ensure!(section.len() == 1, "expected only mcp.tools");
        let declarations = value["tools"]
            .as_object()
            .context("expected mcp.tools object")?;
        ensure!(
            (1..=64).contains(&declarations.len()),
            "expected 1 to 64 MCP tools"
        );
        ensure!(encode(&value).is_some(), "mcp exceeds 1 MiB");
        ensure!(!reserved(&value), "reserved __proto__ in MCP declaration");
        check_public(&value)?;
        let mut tools = BTreeMap::new();
        for (name, raw) in declarations {
            ensure!(logical_id(name) && raw.is_object(), "invalid MCP tool");
            let declaration: Declaration = serde_json::from_value(raw.clone())?;
            let Declaration {
                description,
                input_schema,
                activity,
                workflow,
            } = declaration;
            ensure!(
                !description.is_empty() && description.trim() == description,
                "tool {name}: expected a nonempty, trimmed description"
            );
            let target = match (activity, workflow) {
                (Some(id), None) if logical_id(&id) => Target::Activity(id),
                (None, Some(id)) if logical_id(&id) => Target::Workflow(id),
                _ => bail!("tool {name}: expected exactly one activity or workflow"),
            };
            let validator =
                compile(&input_schema).map_err(|error| anyhow::anyhow!("tool {name}: {error}"))?;
            let public =
                json!({"name":name, "description":description, "inputSchema":input_schema});
            tools.insert(
                name.clone(),
                Tool {
                    target,
                    public,
                    validator,
                },
            );
        }
        Ok(Self { tools })
    }
}

pub(super) fn reserved(value: &Value) -> bool {
    match value {
        Value::Object(map) => map.contains_key("__proto__") || map.values().any(reserved),
        Value::Array(items) => items.iter().any(reserved),
        _ => false,
    }
}

// Discovery is public to the client. As in manifest-security.js, catch
// secret-like property names, including compounds such as `pageToken`.
fn secret_name(key: &str) -> bool {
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
