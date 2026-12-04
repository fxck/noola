import { DISCORD_MAX, MIRROR_MAX_FILES, SPLIT_MAX, layoutQuoted } from "../src/mirror-layout.js";
import type { MirrorFile } from "../src/discord-gateway.js";

// How the Discord mirror lays out a quoted message: pieces within Discord's limit, split between paragraphs and keeping code blocks whole.
// A message that is too long goes as one message with the full text attached. Exit 1 on any fail.

let failures = 0;
function check(name: string, cond: boolean, got?: unknown) {
  if (cond) console.log(`  PASS  ${name}`);
  else { failures++; console.error(`  FAIL  ${name}${got !== undefined ? ` — got: ${JSON.stringify(got)}` : ""}`); }
}

const HEAD = "──────────\n↩️ **Matěj** _(reply sent to customer)_:";
const para = (n: number, len = 300) => Array.from({ length: n }, (_, i) => `Paragraph ${i} ${"w".repeat(len)}`);
const yaml = (lines: number) => ["```yaml", ...Array.from({ length: lines }, (_, i) => `  key${i}: value ${i}`), "```"].join("\n");
const fences = (s: string) => (s.match(/```/g) ?? []).length;
const blankEdge = (p: string) => /^>[ \t]*(\n|$)/.test(p) || /\n>[ \t]*$/.test(p);
const file = (name: string): MirrorFile => ({ name, data: Buffer.from("x") });

function main() {
  // A short message is one piece.
  const short = layoutQuoted(HEAD, "Hello,\n\nthanks for the report.", "", []);
  check("a short message is one piece with each line quoted", short.pieces.length === 1 && short.pieces[0] === `${HEAD}\n> Hello,\n> \n> thanks for the report.`, short.pieces);

  // A long reply with a list and a code block, like the one that showed stray ">" in Discord.
  const body = [...para(8), "- **15:46** one\n- **15:47** two\n- **15:50** three", yaml(20), ...para(6)].join("\n\n");
  const long = layoutQuoted(HEAD, body, "", []);
  const joined = long.pieces.join("\n");
  check("a long message is split into pieces within the limit", long.pieces.length > 1 && long.pieces.every((p) => p.length <= DISCORD_MAX), long.pieces.map((p) => p.length));
  check("no piece starts or ends with an empty quote line", long.pieces.every((p) => !blankEdge(p)), long.pieces.map((p) => p.slice(-20)));
  check("the code block stays in one piece", long.pieces.every((p) => fences(p) % 2 === 0) && long.pieces.some((p) => fences(p) === 2));
  check("every paragraph is posted", ["Paragraph 0", "Paragraph 7", "**15:50** three", "key19: value 19", "Paragraph 5"].every((s) => joined.includes(s)));
  check("only the first piece carries the header", long.pieces[0].startsWith(HEAD) && long.pieces.slice(1).every((p) => !p.includes("Matěj")));
  check("a split message attaches nothing", long.files.length === 0);
  check("paragraphs in a piece are separated by an empty quote line", joined.includes(`${"w".repeat(300)}\n> \n> Paragraph 1 `));
  check("each body line is quoted", long.pieces.flatMap((p) => p.split("\n")).filter((l) => !HEAD.includes(l)).every((l) => l.startsWith(">")));

  // A paragraph longer than one message is cut at its lines, and a line over the limit is wrapped.
  const wall = layoutQuoted(HEAD, [Array.from({ length: 60 }, (_, i) => `line ${i} ${"y".repeat(60)}`).join("\n"), "z".repeat(2500)].join("\n\n"), "", []);
  check("a paragraph over the limit is cut at its lines", wall.pieces.length > 1 && wall.pieces.every((p) => p.length <= DISCORD_MAX), wall.pieces.map((p) => p.length));
  check("a line over the limit is wrapped and stays quoted",
    wall.pieces.flatMap((p) => p.split("\n")).filter((l) => l.includes("zzz")).every((l) => l.startsWith("> ") && l.length <= 1902));

  // A message over SPLIT_MAX goes as one piece with its opening and the full text attached.
  const huge = [...para(30), "the end"].join("\n\n");
  const big = layoutQuoted(HEAD, huge, "_(1 attachment too large to mirror)_", [file("shot.png")]);
  check("a message over the split limit is one piece", huge.length > SPLIT_MAX && big.pieces.length === 1 && big.pieces[0].length <= DISCORD_MAX, big.pieces.map((p) => p.length));
  check("it shows the opening and says the full text is attached",
    big.pieces[0].includes("Paragraph 0") && !big.pieces[0].includes("the end") && big.pieces[0].includes("the full text is attached as message.txt"));
  check("the tail follows the note", big.pieces[0].endsWith("_(1 attachment too large to mirror)_"));
  check("message.txt carries the whole message after the other files",
    big.files.map((f) => f.name).join() === "shot.png,message.txt" && big.files[1].data.toString("utf8") === huge);
  check("the opening never ends on an empty quote line", !blankEdge(big.pieces[0].split("\n_(message")[0]));
  const codeAfter = layoutQuoted(HEAD, [...para(3), yaml(60), ...para(30)].join("\n\n"), "", []);
  check("the opening never cuts a code block",
    codeAfter.pieces.length === 1 && fences(codeAfter.pieces[0]) === 0 && codeAfter.pieces[0].includes("Paragraph 2"), codeAfter.pieces[0].slice(-300));
  const full = Array.from({ length: MIRROR_MAX_FILES }, (_, i) => file(`f${i}.png`));
  const noSlot = layoutQuoted(HEAD, huge, "", full);
  check("without a free file slot the message points to Noola", noSlot.pieces[0].includes("open the ticket in Noola") && noSlot.files.length === MIRROR_MAX_FILES);

  // A code block too long for one message goes as a file named after its language.
  const code = layoutQuoted(HEAD, ["Change it like this:", yaml(120), "```json\n" + `{"a": "${"b".repeat(2000)}"}` + "\n```", "```\nplain\n```", "Thanks"].join("\n\n"), "", []);
  const names = code.files.map((f) => f.name);
  check("a long code block is attached with its language's extension", names.join() === "snippet.yaml,snippet-2.json", names);
  check("the file holds the code without its fences", code.files[0].data.toString("utf8").startsWith("  key0: value 0") && !code.files[0].data.toString("utf8").includes("```"));
  check("the text says where the code went", code.pieces.join("\n").includes("> 📎 _The code block is attached as snippet.yaml._"));
  check("a short code block stays in the text", code.pieces.join("\n").includes("> ```\n> plain\n> ```"));
  const nine = Array.from({ length: MIRROR_MAX_FILES - 1 }, (_, i) => file(`f${i}.png`));
  const lastSlot = layoutQuoted(HEAD, ["intro", yaml(120), ...para(30)].join("\n\n"), "", nine);
  check("the last file slot is kept for message.txt", lastSlot.files.map((f) => f.name).at(-1) === "message.txt" && !lastSlot.pieces[0].includes("snippet"),
    lastSlot.files.map((f) => f.name));
  const unknown = layoutQuoted(HEAD, "```brainfuck\n" + "+".repeat(2000) + "\n```", "", []);
  check("an unknown language is attached as .txt", unknown.files[0]?.name === "snippet.txt", unknown.files.map((f) => f.name));
  // Blank lines inside a code block, as a doubled paste leaves them, can fall at the edge of a piece.
  const crowded = layoutQuoted(HEAD, yaml(120).split("\n").join("\n\n").replace("```yaml\n\n", "```yaml\n"), "", full);
  check("without a free file slot a long code block is posted in pieces",
    crowded.files.length === MIRROR_MAX_FILES && crowded.pieces.length > 1 && crowded.pieces.every((p) => p.length <= DISCORD_MAX));
  check("and no piece starts or ends with an empty quote line", crowded.pieces.every((p) => !blankEdge(p)), crowded.pieces.map((p) => [p.slice(0, 12), p.slice(-12)]));

  // Inline code with fences on one line is text.
  const inline = layoutQuoted(HEAD, `\`\`\`npm ci\`\`\` first.\n\n${yaml(120)}`, "", []);
  check("fences on one line are inline code",
    inline.pieces[0].includes("> ```npm ci``` first.") && inline.files.map((f) => f.name).join() === "snippet.yaml", inline.files.map((f) => f.name));

  // The forum post's links and help follow the quote.
  const post = layoutQuoted("**Subject**\n", body, "\nConsole: <https://example.test>\n\n_help_", []);
  check("the tail goes on the last piece", post.pieces.at(-1)!.endsWith("_help_") && post.pieces.every((p) => p.length <= DISCORD_MAX));
  const empty = layoutQuoted("**Subject**", "", "\n_help_", []);
  check("a post without a message has its header and help", empty.pieces.length === 1 && empty.pieces[0] === "**Subject**\n\n_help_", empty.pieces);

  // A first line longer than the opening's budget is cut, so the opening is never empty.
  const wide = layoutQuoted(HEAD, ["A".repeat(1890), ...para(30)].join("\n\n"), "", []);
  check("an opening whose first line is over the budget shows the cut line", wide.pieces[0].includes("> AAAA") && wide.pieces[0].includes("…\n_(message continues"),
    wide.pieces[0].slice(0, 80));

  // A fence that opens after text, or one of four backticks around three, keeps the code where it is.
  const midLine = layoutQuoted(HEAD, ["Run this: ```bash\nnpm ci\n```", ...para(8)].join("\n\n"), "", []);
  check("a fence that opens after text is inline", midLine.files.length === 0 && midLine.pieces.join("\n").includes("Paragraph 7"), midLine.files.map((f) => f.name));
  const nested = layoutQuoted(HEAD, ["````md\n```yaml\nkey: 1\n```\n````", ...para(8)].join("\n\n"), "", []);
  check("four backticks around three make one block", nested.files.length === 0 && nested.pieces.some((p) => p.includes("> ````md\n> ```yaml\n> key: 1\n> ```\n> ````")));

  // An unclosed fence at the end of a short message leaves no empty quote line at its end.
  const unclosed = layoutQuoted(HEAD, "see:\n```\nnpm ci\n", "", []);
  check("a short message never ends on an empty quote line", unclosed.pieces.length === 1 && !blankEdge(unclosed.pieces[0]), unclosed.pieces);

  // A paragraph that does not fit beside the header is cut, so the header is never a message of its own.
  const tight = layoutQuoted(HEAD, `${"B".repeat(1890)}\n${"c".repeat(80)}\n\nnext para`, "", []);
  check("the header never goes alone", tight.pieces[0].includes("BBBB") && tight.pieces.every((p) => p.length <= DISCORD_MAX), tight.pieces.map((p) => p.length));

  // Above the split limit, only the code block files that the opening mentions are attached.
  const late = layoutQuoted(HEAD, [...para(30), yaml(120), yaml(130)].join("\n\n"), "", []);
  check("code block files past the opening are left to message.txt", late.files.map((f) => f.name).join() === "message.txt", late.files.map((f) => f.name));
  const early = layoutQuoted(HEAD, [yaml(120), ...para(30)].join("\n\n"), "", []);
  check("a code block file that the opening mentions is attached", early.files.map((f) => f.name).join() === "snippet.yaml,message.txt", early.files.map((f) => f.name));

  const links = Array.from({ length: 40 }, (_, i) => `Link ${i}: <https://example.test/${"p".repeat(40)}/${i}>`).join("\n");
  const crammed = layoutQuoted("**Subject**\n", huge, `\n${links}`, []);
  check("a tail that leaves no room is still posted within the limit",
    crammed.pieces.length > 1 && crammed.pieces.every((p) => p.length <= DISCORD_MAX), crammed.pieces.map((p) => p.length));

  if (failures) { console.error(`\nMIRROR-LAYOUT: ${failures} FAILED`); process.exit(1); }
  console.log("MIRROR-LAYOUT: all checks green");
}

main();
