//! Native check protocols. Hash the original request and the ordered Manifest struct,
//! never a round trip through serde_json::Value (which sorts object keys).
use super::store::Job;
use crate::{
    Profile, digest, identifier, now, read, snapshot::Manifest, trusted_dir, valid_digest,
};
use anyhow::{Context, Result, ensure};
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, fmt, net::Ipv4Addr, path::PathBuf};

pub struct Recipe {
    pub check: &'static str,
    pub dispatch: &'static str,
    pub approval: &'static str,
    receipt: &'static str,
}

pub const COUNT_WORDS: Recipe = Recipe {
    check: "count-words/resident-check-v1",
    dispatch: "operator-dispatch/locked-source-v1",
    approval: "native-ssh/locked-source-v1",
    receipt: "wharfie.builder.check.v1",
};
const MARGINAL: Recipe = Recipe {
    check: "marginal-intelligence/mi-check-v2",
    dispatch: "operator-dispatch/registered-source-v2",
    approval: "native-ssh/registered-source-v2",
    receipt: "wharfie.builder.check.v2",
};
pub const MAX_PACKET: usize = 32 * 1024 * 1024;
const TARGET: &str = "x86_64-unknown-linux-gnu";
const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// Value normally keeps the last occurrence. Reject duplicates even in nested
// objects (including fields that the application manifest parser ignores).
struct Unique(Value);

impl<'a> Deserialize<'a> for Unique {
    fn deserialize<D: Deserializer<'a>>(d: D) -> Result<Self, D::Error> {
        struct Json;
        impl<'de> Visitor<'de> for Json {
            type Value = Unique;

            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("JSON without duplicate keys")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Unique, A::Error> {
                let mut value = serde_json::Map::new();
                while let Some(key) = map.next_key::<String>()? {
                    if value.contains_key(&key) {
                        return Err(de::Error::custom("duplicate key"));
                    }
                    value.insert(key, map.next_value::<Unique>()?.0);
                }
                Ok(Unique(Value::Object(value)))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Unique, A::Error> {
                let mut value = Vec::new();
                while let Some(item) = seq.next_element::<Unique>()? {
                    value.push(item.0);
                }
                Ok(Unique(Value::Array(value)))
            }
            fn visit_unit<E>(self) -> Result<Unique, E> {
                Ok(Unique(Value::Null))
            }
            fn visit_str<E>(self, v: &str) -> Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_bool<E>(self, v: bool) -> Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_u64<E>(self, v: u64) -> Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_i64<E>(self, v: i64) -> Result<Unique, E> {
                Ok(Unique(v.into()))
            }
            fn visit_f64<E>(self, v: f64) -> Result<Unique, E> {
                Ok(Unique(v.into()))
            }
        }
        d.deserialize_any(Json)
    }
}

pub fn decode(bytes: &[u8]) -> Result<Value> {
    Ok(serde_json::from_slice::<Unique>(bytes)
        .context("invalid or duplicate-key JSON")?
        .0)
}

fn base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let a = chunk[0];
        let b = chunk.get(1).copied().unwrap_or(0);
        let c = chunk.get(2).copied().unwrap_or(0);
        let digit = |n: u8| ALPHABET[(n & 63) as usize] as char;
        out.push(digit(a >> 2));
        out.push(digit((a << 4) | (b >> 4)));
        out.push(if chunk.len() > 1 {
            digit((b << 2) | (c >> 6))
        } else {
            '='
        });
        out.push(if chunk.len() > 2 { digit(c) } else { '=' });
    }
    out
}

fn fingerprint(public: &str) -> Result<String> {
    // This SSH blob is exactly 51 bytes (17 full groups, no padding).
    let key = public
        .strip_prefix("ssh-ed25519 ")
        .filter(|s| s.len() == 68)
        .context("expected one Ed25519 public key without a comment")?;
    let mut blob = Vec::new();
    for group in key.as_bytes().as_chunks::<4>().0 {
        let mut bits = 0u32;
        for ch in group {
            let index = ALPHABET.iter().position(|x| x == ch).context("bad key")?;
            bits = (bits << 6) | index as u32;
        }
        blob.extend_from_slice(&bits.to_be_bytes()[1..]);
    }
    ensure!(
        blob.starts_with(b"\0\0\0\x0bssh-ed25519\0\0\0\x20"),
        "invalid Ed25519 key"
    );
    Ok(format!(
        "SHA256:{}",
        base64(&Sha256::digest(blob)).trim_end_matches('=')
    ))
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Project {
    package: String,
    bin: String,
    pub manifest: String,
    pub lock: String,
}

// Keep the recorder's Plan closed to native-only fields. Field order here
// and omission of absent fields are part of the existing v1 spool format.
#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub recipe: String,
    pub policy: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<String>,
    pub placement: String,
    pub profile: Profile,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<Project>,
    pub manifest: Manifest,
    pub expires: u64,
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Config {
    #[serde(rename = "schemaVersion")]
    schema_version: u32,
    pub placement: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub public_key: String,
    pub slots: u32,
    pub builds: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<String>,
    pub profile: Profile,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<Project>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Registration {
    pub config: Config,
    pub identity: PathBuf,
}

pub fn host_name(name: &str) -> Result<()> {
    identifier(name)?;
    ensure!(
        name == name.to_ascii_lowercase(),
        "expected lowercase host name"
    );
    Ok(())
}

fn endpoint(name: &str) -> bool {
    if name.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return name.parse::<Ipv4Addr>().is_ok();
    }
    name.len() <= 253
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

impl Config {
    pub fn parse(data: &[u8], name: &str) -> Result<Self> {
        ensure!(data.len() <= 8192, "oversized host profile");
        let value = decode(data)?;
        let cfg: Self = serde_json::from_value(value.clone()).context("invalid host profile")?;
        ensure!(
            json!(cfg) == value,
            "unexpected fields or null host setting"
        );
        cfg.validate(name)?;
        Ok(cfg)
    }

    pub fn validate(&self, name: &str) -> Result<()> {
        host_name(name)?;
        ensure!(
            self.placement == format!("host-{name}"),
            "placement mismatch"
        );
        match (self.schema_version, &self.project) {
            (1, None) => (),
            (2, Some(project)) => ensure!(
                !self.builds
                    && project.package == "marginal-intelligence"
                    && project.bin == "mi"
                    && valid_digest(&project.manifest)
                    && valid_digest(&project.lock),
                "unsupported registered project or build permission"
            ),
            _ => anyhow::bail!("unsupported host profile or project"),
        }
        let account = self.user.as_bytes();
        ensure!(
            endpoint(&self.host)
                && self.port > 0
                && self.user != "root"
                && (1..=32).contains(&account.len())
                && (account[0].is_ascii_lowercase() || account[0] == b'_')
                && account.iter().all(|b| b.is_ascii_lowercase()
                    || b.is_ascii_digit()
                    || matches!(*b, b'_' | b'-')),
            "invalid SSH endpoint or user"
        );
        let p = &self.profile;
        ensure!(
            p.destination == fingerprint(&self.public_key)?,
            "host fingerprint mismatch"
        );
        ensure!(
            p.target == TARGET
                && valid_digest(&p.image)
                && (1..=900).contains(&p.max_seconds)
                && (1..=16 * 1024 * 1024).contains(&p.max_bytes)
                && (1..=32).contains(&self.slots)
                && self.seed.as_deref().is_none_or(valid_digest),
            "unsupported profile, limits or seed"
        );
        Ok(())
    }

    // Selected by the validated registration, never by the peer.
    pub fn recipe(&self) -> &'static Recipe {
        if self.project.is_some() {
            &MARGINAL
        } else {
            &COUNT_WORDS
        }
    }

    pub fn verify(&self, greeting: &Value, control: bool) -> Result<()> {
        let state = greeting["state"]
            .as_str()
            .context("missing service state")?;
        ensure!(
            state == "accepting"
                || (control && matches!(state, "offline" | "draining" | "revoked")),
            "builder not accepting work"
        );
        let recipe = self.recipe().check;
        let mut recipes = vec![recipe];
        if self.builds {
            recipes.push("count-words/resident-build-v1");
        }
        let mut expected = json!({
            "protocol":self.schema_version, "state":state, "architecture":"x86_64", "system":"Linux",
            "target":TARGET, "image":self.profile.image, "recipe":recipe,
            "isolation":"private-no-network-v1", "rust":"1.100.1", "gcc":"13.3.0",
            "cargo":"1.100.1", "glibc":"2.39", "slots":self.slots,
            "placement":self.placement, "profile":self.profile, "seed":self.seed,
            "recipes":recipes
        });
        if let Some(project) = &self.project {
            expected["project"] = json!(project);
        }
        ensure!(
            *greeting == expected,
            "incompatible builder capabilities or policy drift"
        );
        Ok(())
    }
}

// Match dispatch.pack's order: first occurrence of each hash in path order.
struct Blobs(Vec<(String, String)>);

impl Serialize for Blobs {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_map(self.0.iter().map(|(hash, blob)| (hash, blob)))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt<'a> {
    kind: &'static str,
    schema_version: u8,
    submission: &'a str,
    placement: &'a str,
    digest: &'a str,
    state: &'static str,
}

#[derive(Serialize)]
struct Packet<'a> {
    request: &'a str,
    receipt: Receipt<'a>,
    blobs: Blobs,
}

pub fn packet(job: &Job) -> Result<Vec<u8>> {
    let request = read(&job.path.join("request"))?;
    ensure!(digest(&request) == job.record.digest, "changed request");
    let dir = job.path.join("blobs");
    trusted_dir(&dir, 0o077)?;
    let mut seen = BTreeSet::new();
    let mut blobs = Blobs(Vec::new());
    for entry in job.plan.manifest.files.values() {
        if seen.insert(&entry.sha256) {
            ensure!(valid_digest(&entry.sha256), "invalid blob name");
            let bytes = read(&dir.join(&entry.sha256))?;
            ensure!(
                bytes.len() == entry.size && digest(&bytes) == entry.sha256,
                "changed staged blob"
            );
            blobs.0.push((entry.sha256.clone(), base64(&bytes)));
        }
    }
    let data = serde_json::to_vec(&Packet {
        request: std::str::from_utf8(&request)?,
        receipt: Receipt {
            kind: "wharfie.builder.job",
            schema_version: 1,
            submission: &job.record.submission,
            placement: &job.plan.placement,
            digest: &job.record.digest,
            state: "recorded",
        },
        blobs,
    })?;
    ensure!(data.len() <= MAX_PACKET, "oversized transfer");
    Ok(data)
}

pub fn source(plan: &Request) -> Result<String> {
    Ok(digest(&serde_json::to_vec(&plan.manifest)?))
}

pub fn valid_attempt(attempt: &str) -> bool {
    attempt.len() == 32
        && attempt
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn terminal(row: &Value) -> bool {
    matches!(
        row["state"].as_str(),
        Some("complete" | "cancelled" | "expired" | "busy")
    )
}

fn diagnostics(plan: &Request, row: &Value, source: &str) -> Result<()> {
    let events = row["diagnostics"]
        .as_array()
        .context("missing diagnostics")?;
    ensure!(events.len() <= 24, "too many diagnostics");
    if plan.project.is_some()
        && (row["deadline"] == 0 || row["state"] == "queued" || row["state"] == "expired")
    {
        ensure!(events.is_empty(), "diagnostics without a running attempt");
    }
    for e in events {
        ensure!(
            e.as_object()
                .is_some_and(|obj| obj.len() == 9 && obj.contains_key("code"))
                && e["attempt"] == row["attempt"]
                && e["submission"] == row["submission"]
                && e["digest"] == row["digest"]
                && e["sourceDigest"] == source
                && e["path"]
                    .as_str()
                    .is_some_and(|p| plan.manifest.files.contains_key(p))
                && e["message"]
                    .as_str()
                    .is_some_and(|m| m.chars().count() <= 480)
                && (e["code"].is_null()
                    || e["code"].as_str().is_some_and(|c| c.chars().count() <= 64))
                && e["line"].as_u64().is_some_and(|n| n > 0)
                && e["column"].as_u64().is_some_and(|n| n > 0),
            "invalid or stale diagnostic"
        );
    }
    if row["outcome"] == "success" || row.get("check").is_some() {
        ensure!(
            events.is_empty() == (row["outcome"] == "success"),
            "inconsistent diagnostics"
        );
    }
    Ok(())
}

/// Validate the whole response before persisting an attempt or displaying errors.
/// A bare admission row (including a replay) is never proof of a check.
pub fn validate(job: &Job, op: &str, row: &Value, revoked: bool) -> Result<()> {
    let plan = &job.plan;
    let obj = row.as_object().context("invalid job reply")?;
    ensure!(
        row["submission"] == job.record.submission && row["digest"] == job.record.digest,
        "wrong submission or request digest"
    );
    let state = row["state"].as_str().context("missing job state")?;
    if state == "unknown" {
        ensure!(op == "inspect" && obj.len() == 3, "unexpected unknown job");
        return Ok(());
    }
    let complete = state == "complete";
    let busy = state == "busy";
    if busy {
        ensure!(
            plan.project.is_some() && row["deadline"] == 0,
            "invalid capacity refusal"
        );
    }
    let finished = terminal(row);
    let outcome = &row["outcome"];
    let fields = [
        "submission",
        "digest",
        "placement",
        "attempt",
        "deadline",
        "state",
        "outcome",
        "releases",
    ];
    ensure!(
        fields.iter().all(|k| obj.contains_key(*k))
            && obj.keys().all(|k| fields.contains(&k.as_str())
                || (op != "submit" && matches!(k.as_str(), "diagnostics" | "check")))
            && (finished || matches!(state, "queued" | "claimed" | "stopping"))
            && (op != "cancel" || state == "stopping" || finished)
            && row["placement"] == plan.placement
            && row["attempt"].as_str().is_some_and(valid_attempt)
            && (busy
                || row["deadline"] == plan.expires
                || (state == "cancelled" && row["deadline"] == 0))
            && row["releases"].as_u64() == Some(if finished { 1 } else { 0 })
            && if complete {
                matches!(
                    outcome.as_str(),
                    Some(
                        "success"
                            | "compile-error"
                            | "unavailable-input"
                            | "stale-lock"
                            | "unsupported-toolchain"
                            | "output-limit"
                            | "timeout"
                            | "worker-error"
                    )
                )
            } else {
                outcome.is_null()
            },
        "unexpected placement, attempt, state or settlement"
    );
    if op == "submit" {
        return Ok(());
    }
    let source = source(plan)?;
    diagnostics(plan, row, &source)?;
    if let Some(check) = row.get("check") {
        let success = outcome == "success";
        ensure!(
            complete
                && (success || outcome == "compile-error")
                && !revoked
                && now()? < plan.expires.saturating_add(86400),
            "unexpected or expired check receipt"
        );
        let cfg = &job.record.registration.config;
        let recipe = cfg.recipe();
        let mut expected = json!({
            "kind":recipe.receipt, "source":source, "recipe":recipe.check,
            "target":TARGET, "image":plan.profile.image, "submission":job.record.submission,
            "attempt":row["attempt"], "digest":job.record.digest, "seed":plan.seed,
            "exit_code":if success { 0 } else { 101 }, "fresh":success.then_some(false),
            "reused_dependency":plan.seed.is_some()
        });
        if let Some(project) = &cfg.project {
            expected["project"] = json!(project);
        }
        ensure!(*check == expected, "wrong check receipt or Cargo evidence");
    }
    Ok(())
}
