//! Automatic value decoding and hex formatting for Redis byte payloads.
//!
//! Uses mature decompression crates (`flate2` for gzip/zlib, `ruzstd` for zstd)
//! with strict output caps to avoid decompression bombs.

use std::io::Read;

use base64::Engine as _;
use flate2::read::{GzDecoder, ZlibDecoder};
use ruzstd::decoding::StreamingDecoder;

use crate::types::{RedisStringPayload, RedisValueEncoding};

/// Hard cap on preview bytes loaded from a single Redis string key (2 MiB).
pub const MAX_STRING_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
/// Hard cap on decompressed bytes to guard against zip/zstd bombs (4 MiB).
const MAX_DECOMPRESSED_BYTES: usize = 4 * 1024 * 1024;
/// Cap hex dump rendering to keep the UI snappy on large binary blobs (64 KiB).
const MAX_HEX_DUMP_BYTES: usize = 64 * 1024;

/// Builds a rich [`RedisStringPayload`] from raw Redis bytes.
pub fn decode_string_payload(raw: &[u8], total_byte_len: u64, truncated: bool) -> RedisStringPayload {
    let raw_base64 = base64::engine::general_purpose::STANDARD.encode(raw);
    let hex = format_hex_preview(raw);

    // 1. Detect unambiguous compression magic bytes first (only when full value is loaded).
    if !truncated {
        if let Some((enc, name, decompressed)) = try_decompress(raw) {
            let (inner_text, label) = match std::str::from_utf8(&decompressed) {
                Ok(s) => {
                    if let Some(pretty) = try_pretty_json(s) {
                        (pretty, format!("{name} -> json"))
                    } else {
                        (s.to_owned(), name.to_owned())
                    }
                }
                Err(_) => (format_hex_preview(&decompressed), format!("{name} -> binary")),
            };
            return RedisStringPayload {
                text: String::from_utf8_lossy(raw).into_owned(),
                hex,
                raw_base64,
                is_binary: true,
                detected_encoding: enc,
                decoded_preview: Some(inner_text),
                decode_label: Some(label),
                byte_len: total_byte_len,
                truncated,
            };
        }
    }

    // 2. Plain UTF-8 / JSON detection.
    match std::str::from_utf8(raw) {
        Ok(utf8) => {
            // Check for embedded NUL bytes or excessive control bytes that indicate binary data.
            let control_count = utf8
                .bytes()
                .filter(|b| *b < 0x09 || (*b >= 0x0e && *b < 0x20))
                .count();
            let is_binary = raw.contains(&0) || (raw.len() > 16 && control_count * 10 > raw.len());
            if is_binary {
                return RedisStringPayload {
                    text: utf8.to_owned(),
                    hex,
                    raw_base64,
                    is_binary: true,
                    detected_encoding: RedisValueEncoding::BinaryHex,
                    decoded_preview: None,
                    decode_label: None,
                    byte_len: total_byte_len,
                    truncated,
                };
            }

            if !truncated && let Some(pretty) = try_pretty_json(utf8) {
                return RedisStringPayload {
                    text: utf8.to_owned(),
                    hex,
                    raw_base64,
                    is_binary: false,
                    detected_encoding: RedisValueEncoding::Json,
                    decoded_preview: Some(pretty),
                    decode_label: Some("json".to_owned()),
                    byte_len: total_byte_len,
                    truncated,
                };
            }

            RedisStringPayload {
                text: utf8.to_owned(),
                hex,
                raw_base64,
                is_binary: false,
                detected_encoding: RedisValueEncoding::Utf8,
                decoded_preview: None,
                decode_label: None,
                byte_len: total_byte_len,
                truncated,
            }
        }
        Err(_) => RedisStringPayload {
            text: String::from_utf8_lossy(raw).into_owned(),
            hex,
            raw_base64,
            is_binary: true,
            detected_encoding: RedisValueEncoding::BinaryHex,
            decoded_preview: None,
            decode_label: None,
            byte_len: total_byte_len,
            truncated,
        },
    }
}

fn try_decompress(raw: &[u8]) -> Option<(RedisValueEncoding, &'static str, Vec<u8>)> {
    if raw.len() < 4 {
        return None;
    }
    // Gzip magic: 1f 8b
    if raw[0] == 0x1f && raw[1] == 0x8b {
        if let Some(out) = read_bounded(GzDecoder::new(raw)) {
            return Some((RedisValueEncoding::Gzip, "gzip", out));
        }
    }
    // Zstd magic: 28 b5 2f fd
    if raw[0] == 0x28 && raw[1] == 0xb5 && raw[2] == 0x2f && raw[3] == 0xfd {
        if let Ok(decoder) = StreamingDecoder::new(raw) {
            if let Some(out) = read_bounded(decoder) {
                return Some((RedisValueEncoding::Zstd, "zstd", out));
            }
        }
    }
    // Zlib header check: CMF/FLG divisible by 31 and deflate method (CM == 8)
    let cmf = raw[0];
    let flg = raw[1];
    if (cmf & 0x0f) == 8 && ((u16::from(cmf) << 8) | u16::from(flg)) % 31 == 0 {
        if let Some(out) = read_bounded(ZlibDecoder::new(raw)) {
            return Some((RedisValueEncoding::Zlib, "zlib", out));
        }
    }
    None
}

fn read_bounded<R: Read>(reader: R) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut limited = reader.take((MAX_DECOMPRESSED_BYTES + 1) as u64);
    limited.read_to_end(&mut out).ok()?;
    if out.len() > MAX_DECOMPRESSED_BYTES {
        out.truncate(MAX_DECOMPRESSED_BYTES);
    }
    Some(out)
}

fn try_pretty_json(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if !(trimmed.starts_with('{') && trimmed.ends_with('}')
        || trimmed.starts_with('[') && trimmed.ends_with(']'))
    {
        return None;
    }
    let val: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    serde_json::to_string_pretty(&val).ok()
}

/// Formats bytes into a classic 16-byte-per-line hex + ASCII dump.
pub fn format_hex_preview(bytes: &[u8]) -> String {
    let slice = if bytes.len() > MAX_HEX_DUMP_BYTES {
        &bytes[..MAX_HEX_DUMP_BYTES]
    } else {
        bytes
    };
    let mut out = String::with_capacity(slice.len() * 4);
    for (row_idx, chunk) in slice.chunks(16).enumerate() {
        if row_idx > 0 {
            out.push('\n');
        }
        let offset = row_idx * 16;
        out.push_str(&format!("{offset:08x}  "));
        for i in 0..16 {
            if i < chunk.len() {
                out.push_str(&format!("{:02x} ", chunk[i]));
            } else {
                out.push_str("   ");
            }
            if i == 7 {
                out.push(' ');
            }
        }
        out.push_str(" |");
        for &b in chunk {
            if (0x20..=0x7e).contains(&b) {
                out.push(b as char);
            } else {
                out.push('.');
            }
        }
        out.push('|');
    }
    if bytes.len() > MAX_HEX_DUMP_BYTES {
        out.push_str(&format!(
            "\n... ({} more bytes omitted)",
            bytes.len() - MAX_HEX_DUMP_BYTES
        ));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::{GzEncoder, ZlibEncoder};
    use std::io::Write;

    #[test]
    fn detects_json_and_pretty_prints() {
        let raw = br#"{"user":"alice","active":true}"#;
        let payload = decode_string_payload(raw, raw.len() as u64, false);
        assert_eq!(payload.detected_encoding, RedisValueEncoding::Json);
        assert!(!payload.is_binary);
        assert!(payload.decoded_preview.unwrap().contains("\"user\": \"alice\""));
    }

    #[test]
    fn auto_decompresses_gzip_json_and_zlib_text() {
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(br#"{"ok":1}"#).unwrap();
        let compressed = gz.finish().unwrap();

        let payload = decode_string_payload(&compressed, compressed.len() as u64, false);
        assert_eq!(payload.detected_encoding, RedisValueEncoding::Gzip);
        assert_eq!(payload.decode_label.as_deref(), Some("gzip -> json"));
        assert!(payload.decoded_preview.unwrap().contains("\"ok\": 1"));

        let mut zl = ZlibEncoder::new(Vec::new(), Compression::default());
        zl.write_all(b"hello zlib").unwrap();
        let zbytes = zl.finish().unwrap();
        let zpayload = decode_string_payload(&zbytes, zbytes.len() as u64, false);
        assert_eq!(zpayload.detected_encoding, RedisValueEncoding::Zlib);
        assert_eq!(zpayload.decoded_preview.as_deref(), Some("hello zlib"));
    }

    #[test]
    fn handles_binary_blobs_as_hex() {
        let raw = [0xff, 0x00, 0xab, 0xcd, 0x41, 0x42];
        let payload = decode_string_payload(&raw, raw.len() as u64, false);
        assert_eq!(payload.detected_encoding, RedisValueEncoding::BinaryHex);
        assert!(payload.is_binary);
        assert!(payload.hex.contains("ff 00 ab cd 41 42"));
        assert!(payload.hex.contains("|....AB|"));
    }
}
