import { splitForDiscord } from "./channels/format.js";
import type { MirrorFile } from "./discord-gateway.js";

// Lays out a message that the Discord mirror quotes, as the Discord messages it is posted in.

/** Discord's message limit for a bot. */
export const DISCORD_MAX = 2000;
/** Discord takes at most this many files on one message. */
export const MIRROR_MAX_FILES = 10;
// Above this length a message is not split. Its opening is posted as one Discord message, with the full text attached as a file.
export const SPLIT_MAX = 7_500;
// A longer line is wrapped, so a quoted line with its "> " always fits one Discord message.
const QUOTE_LINE_MAX = 1900;
// A quoted code block longer than this goes as a file, so that no Discord message cuts it.
const CODE_BLOCK_MAX = 1800;

const FENCE_OPEN = /^\s*(`{3,})\s*([\w+#.-]*)/;
const FENCE_CLOSE = /^\s*(`{3,})\s*$/;

const EXTENSIONS: Record<string, string> = {
  yaml: "yaml", yml: "yaml", json: "json", js: "js", javascript: "js", jsx: "jsx", ts: "ts", typescript: "ts", tsx: "tsx",
  sh: "sh", bash: "sh", shell: "sh", zsh: "sh", py: "py", python: "py", go: "go", sql: "sql", html: "html", css: "css",
  xml: "xml", toml: "toml", ini: "ini", php: "php", rb: "rb", ruby: "rb", java: "java", rs: "rs", rust: "rs", diff: "diff",
  md: "md", markdown: "md", dockerfile: "dockerfile", nginx: "conf", conf: "conf", env: "env", csv: "csv",
};

interface Block {
  code: boolean;
  lang: string;
  lines: string[];
}

interface Unit {
  code: boolean;
  text: string;
}

/** The posts of one mirrored message, each within DISCORD_MAX, and the files that go with the last one. */
export interface MirrorLayout {
  pieces: string[];
  files: MirrorFile[];
}

/** `line` in pieces of at most `max` UTF-16 units, never splitting a surrogate pair. */
function wrapLine(line: string, max: number): string[] {
  if (line.length <= max) return [line];
  const out: string[] = [];
  for (let i = 0; i < line.length; ) {
    let end = Math.min(i + max, line.length);
    if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1])) end--;
    out.push(line.slice(i, end));
    i = end;
  }
  return out;
}

/** The body's paragraphs and code blocks. Blank lines outside code blocks only separate paragraphs. */
function blocksOf(body: string): Block[] {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ code: false, lang: "", lines: para });
    para = [];
  };
  const fences = (line: string) => (line.match(/`{3,}/g) ?? []).length;
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE_OPEN.exec(lines[i]);
    // A fence that closes on its own line is inline code.
    if (open && fences(lines[i]) === 1) {
      flush();
      const code = [lines[i]];
      const closes = (line: string) => (FENCE_CLOSE.exec(line)?.[1].length ?? 0) >= open[1].length;
      let j = i + 1;
      while (j < lines.length && !closes(lines[j])) code.push(lines[j++]);
      if (j < lines.length) code.push(lines[j]);
      out.push({ code: true, lang: open[2].toLowerCase(), lines: code });
      i = j;
      continue;
    }
    // A fence that opens after text keeps the paragraph going, blank lines included, until it closes.
    if (fences(lines[i]) % 2 === 1) {
      para.push(lines[i]);
      let j = i + 1;
      while (j < lines.length && fences(lines[j]) % 2 === 0) para.push(lines[j++]);
      if (j < lines.length) para.push(lines[j]);
      i = j;
      continue;
    }
    if (lines[i].trim() === "") flush();
    else para.push(lines[i]);
  }
  flush();
  return out;
}

function quote(lines: string[]): string {
  return lines.flatMap((l) => wrapLine(l, QUOTE_LINE_MAX)).map((l) => `> ${l}`).join("\n");
}

/** The code inside a block, without its fences. */
function codeOf(block: Block): string {
  const closed = block.lines.length > 1 && FENCE_CLOSE.test(block.lines[block.lines.length - 1]);
  return `${block.lines.slice(1, closed ? -1 : undefined).join("\n")}\n`;
}

// Discord trims a message, so a quoted blank line at its end shows as a literal ">".
function trimQuote(text: string): string {
  return text.replace(/(\n>[ \t]*)+$/, "").replace(/^(>[ \t]*\n)+/, "");
}

/**
 * Lays out `head`, the quoted `body` and `tail` as Discord messages that are split between paragraphs.
 * An oversized code block is attached as a file, and a body over SPLIT_MAX is cut to its opening with message.txt attached.
 */
export function layoutQuoted(head: string, body: string, tail: string, files: MirrorFile[]): MirrorLayout {
  const laid = layout(head, body, tail, files);
  // If the head or tail leaves no room, such as a post with many links, the piece is split again.
  return { ...laid, pieces: laid.pieces.flatMap((p) => (p.length <= DISCORD_MAX ? [p] : splitForDiscord(p, DISCORD_MAX))) };
}

function layout(head: string, body: string, tail: string, files: MirrorFile[]): MirrorLayout {
  const out = [...files];
  const units: Unit[] = [];
  let snippets = 0;
  for (const block of blocksOf(body)) {
    const text = quote(block.lines);
    // One file slot stays free for message.txt.
    if (block.code && text.length > CODE_BLOCK_MAX && out.length < MIRROR_MAX_FILES - 1) {
      snippets++;
      const name = `snippet${snippets > 1 ? `-${snippets}` : ""}.${EXTENSIONS[block.lang] ?? "txt"}`;
      out.push({ name, data: Buffer.from(codeOf(block), "utf8"), keepWhenRefused: true });
      units.push({ code: false, text: `> 📎 _The code block is attached as ${name}._` });
    } else {
      units.push({ code: block.code, text });
    }
  }
  const whole = [head, units.map((u) => u.text).join("\n> \n"), tail].filter(Boolean).join("\n");
  if (whole.length <= DISCORD_MAX) return { pieces: [trimQuote(whole)], files: out };
  if (whole.length > SPLIT_MAX) return opening(head, units, tail, body, files, out);
  return { pieces: pack(head, units, tail), files: out };
}

/** Packs the units into as few messages as fit, breaking a unit at its lines only when it alone is over the limit. */
function pack(head: string, units: Unit[], tail: string): string[] {
  const pieces: string[] = [];
  let cur = head;
  const put = (chunk: string, sep: string) => {
    if (!cur) cur = chunk;
    else if (cur.length + sep.length + chunk.length <= DISCORD_MAX) cur += sep + chunk;
    else {
      pieces.push(cur);
      cur = chunk;
    }
  };
  units.forEach((u, i) => {
    const sep = i === 0 ? "\n" : "\n> \n";
    // A paragraph that does not fit beside the head starts in the head's message when its first line fits there.
    const besideHead = !u.code && cur === head && cur.length + sep.length + u.text.length > DISCORD_MAX;
    if (u.text.length <= DISCORD_MAX && !besideHead) put(u.text, sep);
    else u.text.split("\n").forEach((line, k) => put(line, k === 0 ? sep : "\n"));
  });
  if (tail) put(tail, "\n");
  if (cur) pieces.push(cur);
  return pieces.map(trimQuote);
}

/**
 * One message with as much of the opening as fits, and the full text attached when a file slot is free.
 * Of the code block files, it keeps only those that the opening mentions.
 */
function opening(head: string, units: Unit[], tail: string, body: string, given: MirrorFile[], files: MirrorFile[]): MirrorLayout {
  const attach = given.length < MIRROR_MAX_FILES;
  const note = attach
    ? "_(message continues - the full text is attached as message.txt)_"
    : "_(message continues - open the ticket in Noola for the rest)_";
  const budget = DISCORD_MAX - [head, note, tail].filter(Boolean).join("\n").length - 1;
  let shown = "";
  for (const u of units) {
    const sep = shown ? "\n> \n" : "";
    if (shown.length + sep.length + u.text.length <= budget) {
      shown += sep + u.text;
      continue;
    }
    // A paragraph is cut at a line. A code block is left out whole.
    if (!u.code) {
      for (const [k, line] of u.text.split("\n").entries()) {
        const s = shown ? (k === 0 ? sep : "\n") : "";
        if (shown.length + s.length + line.length > budget) break;
        shown += s + line;
      }
    }
    break;
  }
  // If the first line alone is over the budget, it is cut, so the opening is never empty.
  if (!shown && units[0] && !units[0].code && budget > 3) shown = `${wrapLine(units[0].text.split("\n")[0], budget - 1)[0]}…`;
  const piece = trimQuote([head, trimQuote(shown), note, tail].filter(Boolean).join("\n"));
  const kept = files.filter((f, i) => i < given.length || shown.includes(f.name));
  if (!attach) return { pieces: [piece], files: kept };
  return { pieces: [piece], files: [...kept.slice(0, MIRROR_MAX_FILES - 1), { name: "message.txt", data: Buffer.from(body, "utf8"), keepWhenRefused: true }] };
}
