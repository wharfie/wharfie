//! The one JSON boundary for both directions. A JavaScript host rounds large
//! integers and drops the sign of `-0`, and serde_json keeps only the last of
//! two equal keys. Reject all three instead of changing a value in transit.
use std::io;

use serde::{Deserialize, Serialize};
use serde_json::ser::{CompactFormatter, Formatter, Serializer};
use serde_json::{Deserializer, Number, Value};

use crate::finite::Finite;

/// Protocol v1's limit for an encoded frame.
pub const MAX_BYTES: usize = 1024 * 1024;
const MAX_DEPTH: usize = 128;
const MAX_INTEGER: f64 = ((1_u64 << 53) - 1) as f64;

/// Every double this large is an integer that JavaScript can't count by one.
fn exact(number: &Number) -> bool {
    number
        .as_f64()
        .is_some_and(|n| n.abs() <= MAX_INTEGER && !(n == 0.0 && n.is_sign_negative()))
}

/// Count object members, or return None for a number that would change.
fn members(value: &Value) -> Option<usize> {
    match value {
        Value::Number(number) => exact(number).then_some(0),
        Value::Array(items) => items.iter().map(members).sum(),
        Value::Object(fields) => fields
            .values()
            .map(members)
            .sum::<Option<usize>>()
            .map(|nested| nested + fields.len()),
        _ => Some(0),
    }
}

/// Count object members and bound nesting depth in candidate JSON text.
/// Returns `None` if nesting exceeds `MAX_DEPTH` (128, matching the host).
fn scan_structure(text: &[u8]) -> Option<usize> {
    let mut count = 0;
    let mut depth = 0_usize;
    let mut quoted = false;
    let mut bytes = text.iter();
    while let Some(byte) = bytes.next() {
        if quoted {
            match byte {
                b'\\' => _ = bytes.next(),
                b'"' => quoted = false,
                _ => {}
            }
            continue;
        }
        match byte {
            b'"' => quoted = true,
            b':' => count += 1,
            b'{' | b'[' => {
                depth += 1;
                if depth > MAX_DEPTH {
                    return None;
                }
            }
            b'}' | b']' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    Some(count)
}

/// Read one value of at most 1 MiB and 128 nesting levels that JavaScript
/// would not change.
pub fn decode(bytes: &[u8]) -> Option<Value> {
    if bytes.len() > MAX_BYTES {
        return None;
    }
    let written = scan_structure(bytes)?;
    let mut de = Deserializer::from_slice(bytes);
    // `scan_structure` already bounded nesting to `MAX_DEPTH` (128), avoiding
    // serde_json's 127-container off-by-one against the host's 128-level limit.
    de.disable_recursion_limit();
    let value = Value::deserialize(&mut de).ok()?;
    de.end().ok()?;
    (members(&value)? == written).then_some(value)
}

/// A decimal's significant digits and power of ten, however it is spelled.
fn decimal(number: &str) -> Option<(String, i64)> {
    let (mantissa, exponent) = number.split_once(['e', 'E']).unwrap_or((number, "0"));
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = format!("{whole}{fraction}");
    let kept = digits.trim_end_matches('0');
    let significant = kept.trim_start_matches(['-', '0']);
    if significant.is_empty() {
        return Some((String::new(), 0));
    }
    // No text of at most 1 MiB needs a larger exponent for a finite double.
    let exponent = i64::from(exponent.parse::<i32>().ok()?);
    let power = exponent - fraction.len() as i64 + (digits.len() - kept.len()) as i64;
    Some((significant.to_owned(), power))
}

/// Whether the shortest decimal for a number's double is the number itself.
fn survives(number: &str) -> bool {
    let shortest = number.parse().ok().and_then(Number::from_f64);
    shortest.is_some_and(|shortest| {
        let written = decimal(number);
        written.is_some() && written == decimal(&shortest.to_string())
    })
}

/// The number tokens in JSON that has already been parsed.
fn numbers(mut text: &str) -> impl Iterator<Item = &str> {
    std::iter::from_fn(move || {
        loop {
            let start = text.find(|c: char| matches!(c, '"' | '-' | '0'..='9'))?;
            text = &text[start..];
            if let Some(mut string) = text.strip_prefix('"') {
                while let Some(escape) = string.find(['"', '\\']) {
                    let closed = string.as_bytes()[escape] == b'"';
                    string = &string[escape + 1..];
                    if closed {
                        break;
                    }
                    // Whatever was escaped is ASCII.
                    string = &string[1..];
                }
                text = string;
                continue;
            }
            let end = text.find([',', ']', '}', ' ', '\t', '\n', '\r']);
            let (number, rest) = text.split_at(end.unwrap_or(text.len()));
            text = rest;
            return Some(number);
        }
    })
}

/// Store `1.0` and `1e2` as the integers they are, so that they deserialize
/// into an integer type. `decode` has checked that an `i64` can hold them.
fn whole(value: &mut Value) {
    match value {
        Value::Number(number) => {
            if let Some(n) = number.as_f64().filter(|n| n.fract() == 0.0) {
                *number = (n as i64).into();
            }
        }
        Value::Array(items) => items.iter_mut().for_each(whole),
        Value::Object(fields) => fields.values_mut().for_each(whole),
        _ => {}
    }
}

/// Read one value for the portable contract. Unlike [`decode`], refuse a
/// decimal that a double would round, and read an integer in any spelling.
pub(crate) fn decode_exact(bytes: &[u8]) -> Option<Value> {
    let mut value = decode(bytes)?;
    if !numbers(std::str::from_utf8(bytes).ok()?).all(survives) {
        return None;
    }
    whole(&mut value);
    Some(value)
}

/// Whether a JSON value stays within `max_depth` levels of nested containers.
pub(crate) fn within_depth(value: &Value, max_depth: usize) -> bool {
    match value {
        Value::Array(items) => {
            max_depth > 0 && items.iter().all(|item| within_depth(item, max_depth - 1))
        }
        Value::Object(fields) => {
            max_depth > 0
                && fields
                    .values()
                    .all(|item| within_depth(item, max_depth - 1))
        }
        _ => true,
    }
}

/// Convert author data by way of its text, so that duplicate keys from
/// `#[serde(flatten)]` are seen before a map collapses them. Keep one level of
/// headroom for the enclosing protocol frame.
pub(crate) fn to_value(output: impl Serialize) -> Option<Value> {
    let value = decode(&serde_json::to_vec(&Finite(&output)).ok()?)?;
    within_depth(&value, MAX_DEPTH - 1).then_some(value)
}

/// Write doubles as JavaScript does (ECMA-262 Number::toString). The host
/// measures a frame by encoding it again, and strict parsers compare its
/// digits against JavaScript's `String(n)`. `CompactFormatter` supplies the
/// shortest decimal with ECMA-262's round-half-to-even tie breaking.
struct HostNumbers;

impl Formatter for HostNumbers {
    fn write_f64<W: ?Sized + io::Write>(&mut self, writer: &mut W, n: f64) -> io::Result<()> {
        if !n.is_finite() {
            return CompactFormatter.write_f64(writer, n);
        }
        if n == 0.0 {
            return writer.write_all(b"0");
        }
        if n.is_sign_negative() {
            writer.write_all(b"-")?;
        }
        let mut raw = [0_u8; 32];
        let mut cursor = io::Cursor::new(raw.as_mut_slice());
        CompactFormatter.write_f64(&mut cursor, n.abs())?;
        let len = cursor.position() as usize;
        let text = std::str::from_utf8(&raw[..len]).expect("ASCII float");
        let (mantissa, base_exp) = match text.split_once(['e', 'E']) {
            Some((mantissa, exp)) => (mantissa, exp.parse::<i32>().expect("integer exponent")),
            None => (text, 0),
        };
        let mut digits = [0_u8; 32];
        let mut digit_len = 0;
        let mut before_dot = None;
        for byte in mantissa.bytes() {
            if byte == b'.' {
                before_dot = Some(digit_len);
            } else {
                digits[digit_len] = byte;
                digit_len += 1;
            }
        }
        let digits = &digits[..digit_len];
        let before_dot = before_dot.unwrap_or(digit_len) as i32;
        let first = digits
            .iter()
            .position(|&b| b != b'0')
            .expect("nonzero float");
        let last = digits
            .iter()
            .rposition(|&b| b != b'0')
            .expect("nonzero float");
        let sig = &digits[first..=last];
        let k = sig.len() as i32;
        // ECMA-262 `n`: |value| = 0.<sig> * 10^n, so scientific exponent is n - 1.
        let n_exp = base_exp + before_dot - first as i32;
        if (k..=21).contains(&n_exp) {
            writer.write_all(sig)?;
            for _ in k..n_exp {
                writer.write_all(b"0")?;
            }
        } else if (1..k).contains(&n_exp) {
            let split = n_exp as usize;
            writer.write_all(&sig[..split])?;
            writer.write_all(b".")?;
            writer.write_all(&sig[split..])?;
        } else if (-5..=0).contains(&n_exp) {
            writer.write_all(b"0.")?;
            for _ in 0..(-n_exp) {
                writer.write_all(b"0")?;
            }
            writer.write_all(sig)?;
        } else {
            writer.write_all(&sig[..1])?;
            if sig.len() > 1 {
                writer.write_all(b".")?;
                writer.write_all(&sig[1..])?;
            }
            let sci = n_exp - 1;
            if sci >= 0 {
                write!(writer, "e+{sci}")?;
            } else {
                write!(writer, "e{sci}")?;
            }
        }
        Ok(())
    }
}

/// Write a value of at most 1 MiB with the numbers as JavaScript writes them.
pub fn encode(value: &Value) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    value
        .serialize(&mut Serializer::with_formatter(&mut bytes, HostNumbers))
        .ok()?;
    (bytes.len() <= MAX_BYTES).then_some(bytes)
}

/// Array indexes in numeric order, then other keys by UTF-16 code unit.
fn canonical_order(key: &str) -> (u32, Vec<u16>) {
    let index = key.parse().ok().filter(|n: &u32| n.to_string() == key);
    (index.unwrap_or(u32::MAX), key.encode_utf16().collect())
}

/// Write JSON in the portable contract's canonical form. Two values that mean
/// the same JSON, such as `1` and `1.0`, have the same text. Object keys that
/// are array indexes come first, in numeric order. The others follow in order
/// of their UTF-16 code units. This doesn't refuse what the contract does, such
/// as `-0.0` or an integer beyond 2⁵³ − 1, so check other input first.
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let items: Vec<_> = items.iter().map(canonical).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(fields) => {
            let mut fields: Vec<_> = fields.iter().collect();
            fields.sort_by_cached_key(|(key, _)| canonical_order(key));
            let fields: Vec<_> = fields
                .into_iter()
                .map(|(key, item)| canonical(&key.as_str().into()) + ":" + &canonical(item))
                .collect();
            format!("{{{}}}", fields.join(","))
        }
        scalar => {
            let mut text = Vec::new();
            scalar
                .serialize(&mut Serializer::with_formatter(&mut text, HostNumbers))
                .expect("a scalar in memory");
            String::from_utf8(text).expect("serde_json writes UTF-8")
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde_json::json;

    use super::*;

    #[test]
    fn rejects_ambiguous_or_lossy_input() {
        for text in [
            r#"{"nested":{"key":0,"\u006bey":1}}"#,
            r#"[{"a":{"b":1},"a":{"b":1}}]"#,
            "[-0]",
            "[-0.0]",
            "1e400",
            "9007199254740992",
            "-9007199254740993",
            "1e20",
            "true false",
            r#""\ud800""#,
            "",
        ] {
            assert_eq!(decode(text.as_bytes()), None, "{text}");
        }
        assert_eq!(decode(b"\"\xff\""), None);
    }

    #[test]
    fn exact_numbers_keep_their_decimal_value() {
        for (text, number) in [
            ("1.0", json!(1)),
            ("1e2", json!(100)),
            ("0e2", json!(0)),
            ("1.50", json!(1.5)),
            ("10e-8", json!(1e-7)),
            ("1.00E-6", json!(1e-6)),
            ("5e-324", json!(5e-324)),
            ("-9007199254740991.0", json!(-9007199254740991_i64)),
            ("2.9802322387695312e-8", json!(2.0_f64.powi(-25))),
        ] {
            assert_eq!(decode_exact(text.as_bytes()), Some(number), "{text}");
        }
        for (text, rounded) in [
            ("0.10000000000000001", true),
            ("1.0000000000000001", true),
            ("1e-324", true),
            ("1e-400", true),
            ("1e-99999999999", true),
            ("-0.000e+2", false),
            ("9007199254740992.0", false),
        ] {
            let nested = format!(r#"{{"0.1\\":["\"0.1",0.1, {text} ]}}"#);
            assert_eq!(decode(nested.as_bytes()).is_some(), rounded, "{text}");
            assert_eq!(decode_exact(nested.as_bytes()), None, "{text}");
        }
        // Digits in a string are not a number.
        let text = r#"{"1e-400\"":"1.0000000000000001\\","a":-1.5e-7}"#;
        assert_eq!(decode_exact(text.as_bytes()), decode(text.as_bytes()));
        assert!(decode_exact(text.as_bytes()).is_some());
    }

    #[test]
    fn canonical_text_orders_keys_as_javascript_does() {
        let value = json!({
            "b": [1.5, {"z": null, "a": true}],
            "\u{e000}": 1,
            "\u{10000}": 2,
            "10": 3,
            "2": 4,
            "01": 5,
            "4294967295": 6,
            "4294967294": 7,
            "": "\u{1f}\n\"\u{2028}"
        });
        let text = concat!(
            r#"{"2":4,"10":3,"4294967294":7,"":"\u001f\n\""#,
            "\u{2028}",
            r#"","01":5,"4294967295":6,"b":[1.5,{"a":true,"z":null}],"#,
            "\"\u{10000}\":2,\"\u{e000}\":1}"
        );
        assert_eq!(canonical(&value), text);
    }

    #[test]
    fn colons_and_escapes_in_strings_are_not_members() {
        for value in [
            json!({"a:b": "c:\"d\":\\", "\\": ":", "e": [{}, {"f": "\\\""}]}),
            json!([
                0.1,
                1e-7,
                5e-324,
                // Off by one bit without serde_json's float_roundtrip.
                981.1497492526701,
                9007199254740991_u64,
                -9007199254740991_i64
            ]),
        ] {
            let bytes = encode(&value).unwrap();
            assert_eq!(decode(&bytes), Some(value));
        }
    }

    #[derive(Serialize)]
    struct Flattened {
        id: u8,
        #[serde(flatten)]
        rest: BTreeMap<&'static str, u8>,
    }

    #[derive(Serialize)]
    enum Shape {
        Newtype(f64),
        Tuple(u8, f64),
        Struct { value: Option<f32> },
    }

    #[test]
    fn rejects_output_that_serde_json_would_coerce() {
        assert_eq!(to_value(vec![Some(f64::NAN)]), None);
        assert_eq!(to_value(f32::INFINITY), None);
        assert_eq!(to_value(BTreeMap::from([("key", f64::NAN)])), None);
        assert_eq!(to_value(Shape::Newtype(f64::NAN)), None);
        assert_eq!(to_value(Shape::Tuple(1, f64::NEG_INFINITY)), None);
        let value = Some(f32::NAN);
        assert_eq!(to_value(Shape::Struct { value }), None);
        assert_eq!(to_value(-0.0), None);
        assert_eq!(to_value(u64::MAX), None);
        assert_eq!(to_value(i128::MIN), None);
        let rest = BTreeMap::from([("id", 2)]);
        assert_eq!(to_value(Flattened { id: 1, rest }), None);
    }

    #[test]
    fn preserves_ordinary_serde_output() {
        let rest = BTreeMap::from([("other", 2)]);
        for (value, expected) in [
            (to_value(None::<f32>), json!(null)),
            (to_value((1_u128, 'c', "s")), json!([1, "c", "s"])),
            (to_value(BTreeMap::from([(1, 0.1)])), json!({"1": 0.1})),
            (to_value(Shape::Tuple(1, 0.5)), json!({"Tuple": [1, 0.5]})),
            (
                to_value(Flattened { id: 1, rest }),
                json!({"id": 1, "other": 2}),
            ),
            (to_value(json!({"a": [{}, null]})), json!({"a": [{}, null]})),
        ] {
            assert_eq!(value, Some(expected));
        }
    }

    #[test]
    fn writes_numbers_as_javascript_does() {
        let value = json!([
            1.0,
            1.5e10,
            1e-6,
            9.999999999999997e-7,
            0.00012,
            1e-7,
            2.0_f64.powi(-25),
            1e15_f64 + 0.25,
            -1.5e-9,
            5e-324,
            0.0,
            7
        ]);
        let text = concat!(
            "[1,15000000000,0.000001,9.999999999999997e-7,0.00012,1e-7,",
            "2.9802322387695312e-8,1000000000000000.2,-1.5e-9,5e-324,0,7]"
        );
        assert_eq!(encode(&value).unwrap(), text.as_bytes());
        // Shorter than 1 MiB as serde_json writes it, but not for the host.
        let value = to_value(vec![1e-6; 200_000]).unwrap();
        assert!(serde_json::to_vec(&value).unwrap().len() < MAX_BYTES);
        assert_eq!(encode(&value), None);
    }

    #[test]
    fn bounds_size_and_nesting() {
        assert!(to_value("a".repeat(MAX_BYTES - 2)).is_some());
        assert!(to_value("a".repeat(MAX_BYTES - 1)).is_none());
        // Frames allow 128 levels (matching the host), while authored values
        // leave one level for the enclosing frame.
        let nested = |depth| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
        let depth_127 = decode(nested(127).as_bytes()).unwrap();
        let depth_128 = decode(nested(128).as_bytes()).unwrap();
        assert!(decode(nested(129).as_bytes()).is_none());
        assert!(to_value(&depth_127).is_some());
        assert!(to_value(&depth_128).is_none());
        let depth_64 = decode(nested(64).as_bytes()).unwrap();
        let depth_65 = decode(nested(65).as_bytes()).unwrap();
        assert!(within_depth(&json!(true), 0));
        assert!(within_depth(&depth_64, 64));
        assert!(!within_depth(&depth_65, 64));
    }
}
