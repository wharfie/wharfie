//! The portable boundary also rejects a decimal rounded to *another* decimal.
//! Keep that extra restriction out of the embedded SDK's wire protocol.
use crate::native::ids;
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use wharfie_app::host::{MAX_BYTES, decode};

pub const MAX: u64 = (1 << 53) - 1;

pub fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn canonical(value: &Value) -> Vec<u8> {
    let mut bytes = Vec::new();
    ids::canonical(value, &mut bytes);
    bytes
}

pub fn digest(value: &Value) -> String {
    sha(&canonical(value))
}

// Compare significant digits and base-ten scale, not two f64 parses.
fn decimal(text: &str) -> Result<(String, i64)> {
    let (mantissa, exponent) = text.split_once(['e', 'E']).unwrap_or((text, "0"));
    let digits = mantissa.replace('.', "");
    let digits = digits.trim_start_matches('0');
    if digits.is_empty() {
        return Ok((String::new(), 0));
    }
    let trimmed = digits.trim_end_matches('0');
    let fraction = mantissa.split_once('.').map_or(0, |(_, f)| f.len());
    let scale = (digits.len() - trimmed.len()) as i64 - fraction as i64;
    Ok((
        trimmed.to_owned(),
        scale
            .checked_add(exponent.parse()?)
            .context("exponent overflow")?,
    ))
}

pub fn parse(bytes: &[u8]) -> Result<Value> {
    // The SDK handles UTF-8, syntax, duplicate decoded keys, nesting, signed
    // zero, non-finite numbers and safe integers before we look at lexemes.
    let mut value = decode(bytes).context("invalid document")?;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                i += 1;
                while bytes[i] != b'"' {
                    i += if bytes[i] == b'\\' { 2 } else { 1 };
                }
                i += 1;
            }
            b'0'..=b'9' => {
                let begin = i;
                while bytes
                    .get(i)
                    .is_some_and(|b| matches!(b, b'0'..=b'9' | b'E' | b'e' | b'.' | b'-' | b'+'))
                {
                    i += 1;
                }
                let token = std::str::from_utf8(&bytes[begin..i])?;
                let shortest = serde_json::to_string(&token.parse::<f64>()?)?;
                ensure!(decimal(token)? == decimal(&shortest)?, "lossy number");
            }
            _ => i += 1,
        }
    }
    // 1.0 and 1 denote the same value. The frame limit applies to the
    // received bytes, not to a longer normalized spelling (e.g. 1e-6).
    crate::ledger::normalize_numbers(&mut value)?;
    Ok(value)
}

pub fn read(input: &mut impl Read, limit: usize) -> Result<Vec<u8>> {
    let mut header = [0; 4];
    input.read_exact(&mut header)?;
    let n = u32::from_be_bytes(header) as usize;
    ensure!((1..=limit).contains(&n), "invalid length");
    let mut body = vec![0; n];
    input.read_exact(&mut body)?;
    Ok(body)
}

pub fn write(out: &mut impl Write, body: &[u8]) -> Result<()> {
    ensure!((1..=MAX_BYTES).contains(&body.len()), "invalid length");
    out.write_all(&(body.len() as u32).to_be_bytes())?;
    out.write_all(body)?;
    out.flush()?;
    Ok(())
}

pub fn keys(value: &Value, fields: &[&str]) -> Result<()> {
    ensure!(
        value.as_object().is_some_and(
            |obj| obj.len() == fields.len() && fields.iter().all(|key| obj.contains_key(*key))
        ),
        "unexpected fields"
    );
    Ok(())
}

pub fn identifier(name: &str) -> bool {
    (1..=63).contains(&name.len())
        && name.as_bytes()[0].is_ascii_lowercase()
        && name.split('-').all(|word| {
            !word.is_empty()
                && word
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        })
}

pub fn hash(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    })
}
