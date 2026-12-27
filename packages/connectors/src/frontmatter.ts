// A small, safe frontmatter reader and writer. It understands only what Markdown vaults commonly use:
//   key: value
//   key: "quoted value"
//   key: [a, b, "c, d"]
//   key:            (followed by "  - item" lines: a list of strings)
// between a leading "---" line and the next "---" line. Anything else (nested maps, anchors, tags, multi-line
// strings) is ignored, never interpreted. No YAML library, no evaluation: quoted strings are read with
// JSON.parse, which only builds data.

export type FrontValue = string | number | boolean | null | string[];
export type Frontmatter = Record<string, FrontValue>;

export interface ParsedNote {
  frontmatter: Frontmatter;
  body: string;
  /** True when the file started with a frontmatter block. */
  hadFrontmatter: boolean;
}

const KEY = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*:(?:\s+(.*))?$/;
// Unsupported metadata can be ignored. A missed reader declaration can expose a note to a wider folder default.
const READER_LINE = /^[ \t]*['"]?(?:smartware_)?readers['"]?[ \t]*:/im;

function unquote(s: string, readers = false): string {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try { return String(JSON.parse(t)); }
    catch {
      if (readers) throw new Error("invalid quoted frontmatter readers entry");
      return t.slice(1, -1);
    }
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  if (readers && /^['"]/.test(t)) throw new Error("unterminated quote in frontmatter readers");
  return t;
}

/** Split "a, b, \"c, d\"" on commas outside quotes. */
function splitList(inner: string, readers: boolean): string[] {
  const out: string[] = [];
  let cur = "", q: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (q) {
      cur += ch;
      if (ch === "\\" && q === '"' && i + 1 < inner.length) { cur += inner[++i]; continue; }
      if (ch === "'" && q === "'" && inner[i + 1] === "'") { cur += inner[++i]; continue; }
      if (ch === q) q = null;
    } else if ((ch === '"' || ch === "'") && !cur.trim()) { q = ch; cur += ch; }
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  if (readers && q) throw new Error("unterminated quote in frontmatter readers");
  if (cur.trim() || out.length) out.push(cur);
  return out.map((s) => unquote(s, readers)).filter((x) => x !== "");
}

/** Ignore comments outside quoted strings, including quotes in inline lists. */
function stripComment(raw: string): string {
  const text = raw.trim();
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (quote === '"' && ch === "\\") i++;
      else if (ch === quote) {
        if (ch === "'" && text[i + 1] === "'") i++;
        else quote = "";
      }
    } else if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]!))) {
      return text.slice(0, i).trimEnd();
    } else if ((ch === '"' || ch === "'") && (i === 0 || /[\s,[]/.test(text[i - 1]!))) {
      quote = ch;
    }
  }
  return text;
}

export function parseValue(raw: string | undefined, readers = false): FrontValue {
  if (raw === undefined) return null;
  const v = stripComment(raw);
  if (v === "" || v === "~" || v === "null") return null;
  if (v.startsWith("[") && v.endsWith("]")) return splitList(v.slice(1, -1), readers);
  if (readers && (v.startsWith("[") || v.endsWith("]"))) throw new Error("malformed frontmatter readers list");
  if (readers && v.includes(",")) return splitList(v, true);
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(v) && v.length < 16) return Number(v);
  return unquote(v, readers);
}

export function parseNote(text: string): ParsedNote {
  const src = text.replace(/^﻿/, "");
  const m = /^---[ \t]*\r?\n/.exec(src);
  if (!m) return { frontmatter: {}, body: src, hadFrontmatter: false };
  const rest = src.slice(m[0].length);
  const end = /(^|\r?\n)---[ \t]*(\r?\n|$)/.exec(rest);
  if (!end) {
    if (READER_LINE.test(rest)) throw new Error("unterminated frontmatter with readers");
    return { frontmatter: {}, body: src, hadFrontmatter: false };
  }
  const block = rest.slice(0, end.index);
  const body = rest.slice(end.index + end[0].length);
  const fm: Frontmatter = Object.create(null);
  const lines = block.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const k = KEY.exec(line);
    if (READER_LINE.test(line) && k?.[1] !== "readers" && k?.[1] !== "smartware_readers") {
      throw new Error("unsupported readers declaration in frontmatter");
    }
    if (!k) continue; // indented or unsupported syntax: ignored, never interpreted
    const key = k[1]!;
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    const readers = key === "readers" || key === "smartware_readers";
    if (readers && Object.hasOwn(fm, key)) throw new Error("duplicate readers in frontmatter");
    let val = parseValue(k[2], readers);
    // a block list ("key:" then "  - a" lines) is common enough to support as a list of strings
    if (val === null) {
      const items: string[] = [];
      while (i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1]!)) {
        items.push(unquote(stripComment(lines[++i]!.replace(/^\s+-\s+/, "")), readers));
      }
      if (items.length) val = items;
    }
    fm[key] = val;
  }
  return { frontmatter: { ...fm }, body, hadFrontmatter: true };
}

function quoteIfNeeded(s: string): string {
  if (s === "" || /^[\s]|[\s]$/.test(s) || /[:#,[\]{}"'\n\r]|^[-?!&*|>%@`]/.test(s) || /^(true|false|null|~|-?\d+(\.\d+)?)$/.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

export function formatValue(v: FrontValue): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "[" + v.map((x) => quoteIfNeeded(String(x))).join(", ") + "]";
  if (typeof v === "string") return quoteIfNeeded(v);
  return String(v);
}

/** Render frontmatter so that parseNote reads back the same values. */
export function formatFrontmatter(fm: Frontmatter): string {
  const keys = Object.keys(fm).filter((k) => KEY.test(`${k}: x`));
  if (!keys.length) return "";
  return "---\n" + keys.map((k) => `${k}: ${formatValue(fm[k]!)}`).join("\n") + "\n---\n";
}
