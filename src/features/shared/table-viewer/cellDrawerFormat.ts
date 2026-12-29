export type CellDrawerFormat = "text" | "json" | "hex";

/**
 * Encodes a JS string into RFC 3629 UTF-8 bytes without truncating multibyte characters.
 * Works uniformly in QuickJS and browsers even if `TextEncoder` is absent.
 */
export function utf8Encode(text: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text);
  }
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let codePoint = text.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = ((codePoint - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (codePoint <= 0x7f) {
      bytes.push(codePoint);
    } else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

/** Formats raw bytes as a classic 16-byte-per-row offset + hex + ASCII dump. */
export function bytesToHexDump(bytes: Uint8Array | readonly number[]): string {
  const lines: string[] = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const chunk = Array.from(bytes.slice(i, i + 16));
    const offset = i.toString(16).padStart(8, "0");
    const hex = chunk.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
    const ascii = chunk
      .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : "."))
      .join("");
    lines.push(`${offset}  ${hex.padEnd(47, " ")}  |${ascii}|`);
  }
  return lines.join("\n");
}

/** Pretty-prints valid JSON text while returning non-JSON text verbatim. */
export function tryPrettyJson(text: string): { formatted: string; valid: boolean } {
  try {
    return { formatted: JSON.stringify(JSON.parse(text), null, 2), valid: true };
  } catch {
    return { formatted: text, valid: false };
  }
}

/** Derives the hex dump view for a drawer cell without mutating its canonical text. */
export function buildDrawerHexDump(
  text: string,
  rawBytes: Uint8Array | readonly number[] | null,
): string {
  if (rawBytes !== null) {
    return bytesToHexDump(rawBytes);
  }
  return bytesToHexDump(utf8Encode(text));
}
