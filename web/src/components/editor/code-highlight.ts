import { useEffect } from "react";
import { $isCodeNode, CodeNode, PrismTokenizer, registerCodeHighlighting } from "@lexical/code";
import { $findMatchingParent, mergeRegister } from "@lexical/utils";
import { $getNodeByKey, $getSelection, $isRangeSelection, $isTextNode, $setSelection, type LexicalNode, type RangeSelection } from "lexical";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import type { LexicalEditor } from "lexical";
// Prism and the languages that its extra languages build on load first. Each language adds itself to the global Prism.
import "prismjs";
import "prismjs/components/prism-markup.js";
import "prismjs/components/prism-clike.js";
import "prismjs/components/prism-javascript.js";
import "prismjs/components/prism-typescript.js";
import "prismjs/components/prism-markup-templating.js";
import "prismjs/components/prism-jsx.js";
import "prismjs/components/prism-tsx.js";
import "prismjs/components/prism-php.js";
import "prismjs/components/prism-yaml.js";
import "prismjs/components/prism-bash.js";
import "prismjs/components/prism-json.js";
import "prismjs/components/prism-go.js";
import "prismjs/components/prism-docker.js";
import "prismjs/components/prism-nginx.js";
import "prismjs/components/prism-toml.js";
import "prismjs/components/prism-ini.js";
import "prismjs/components/prism-diff.js";

const prism = (globalThis as { Prism?: { languages: Record<string, unknown> } }).Prism;

// Names that people write for a language that Prism knows by another name.
const ALIASES: Record<string, string> = { golang: "go", zsh: "bash", jsonc: "json", json5: "json", dotenv: "bash", env: "bash" };

// A longer block stays plain, so that a pasted log does not slow down the thread.
const HIGHLIGHT_MAX_CHARS = 50_000;

type Tokens = ReturnType<typeof PrismTokenizer.tokenize>;

/** The Prism language for a block's language, or null. Prism.languages also holds helpers such as `extend`, which are not grammars. */
function grammarName(language: string | undefined): string | null {
  const lower = language?.trim().toLowerCase() ?? "";
  const name = ALIASES[lower] ?? lower;
  const grammar = name ? prism?.languages[name] : undefined;
  return typeof grammar === "object" && grammar !== null ? name : null;
}

function textOf(token: Tokens[number] | Tokens): string {
  if (typeof token === "string") return token;
  if (Array.isArray(token)) return token.map(textOf).join("");
  return textOf(token.content as Tokens[number] | Tokens);
}

/** Lexical colours a token by its own type only, so each diff line becomes one `inserted` or `deleted` token. */
function flattenDiff(tokens: Tokens): Tokens {
  return tokens.map((t) => {
    if (typeof t === "string") return t;
    if (t.type.startsWith("inserted")) return { type: "inserted", content: textOf(t) };
    if (t.type.startsWith("deleted")) return { type: "deleted", content: textOf(t) };
    return t.type === "coord" ? t : textOf(t);
  });
}

/**
 * Colours a code block in its language and leaves a block without a known language plain, as Discord does.
 * The empty default keeps a block without a language that way, so its Markdown stays a bare fence.
 */
const tokenizer: typeof PrismTokenizer = {
  defaultLanguage: "",
  tokenize: (code, language) => {
    const name = code.length <= HIGHLIGHT_MAX_CHARS ? grammarName(language) : null;
    if (!name) return [code];
    const tokens = PrismTokenizer.tokenize(code, name);
    return name === "diff" ? flattenDiff(tokens) : tokens;
  },
};

/** Where the caret is, kept as a text offset in a code block, because highlighting replaces the block's nodes. */
type Caret = { selection: RangeSelection } | { codeKey: string; offset: number };

function $caretOf(selection: RangeSelection): Caret {
  const anchor = selection.anchor;
  const code = $findMatchingParent(anchor.getNode(), $isCodeNode);
  if (!$isCodeNode(code)) return { selection: selection.clone() };
  const size = (nodes: LexicalNode[]) => nodes.reduce((n, node) => n + node.getTextContentSize(), 0);
  const offset = anchor.type === "text" ? anchor.offset + size(anchor.getNode().getPreviousSiblings()) : size(code.getChildren().slice(0, anchor.offset));
  return { codeKey: code.getKey(), offset };
}

function sameCaret(a: Caret, b: Caret): boolean {
  if ("selection" in a || "selection" in b) return "selection" in a && "selection" in b && a.selection.is(b.selection);
  return a.codeKey === b.codeKey && a.offset === b.offset;
}

function $restoreCaret(caret: Caret): void {
  if ("selection" in caret) {
    const { anchor, focus } = caret.selection;
    if ($getNodeByKey(anchor.key)?.isAttached() && $getNodeByKey(focus.key)?.isAttached()) $setSelection(caret.selection.clone());
    return;
  }
  const code = $getNodeByKey(caret.codeKey);
  if (!$isCodeNode(code) || !code.isAttached()) return;
  let left = caret.offset;
  for (const [index, child] of code.getChildren().entries()) {
    const size = child.getTextContentSize();
    // An empty line has no text node, so the caret goes between the block's children there.
    if (left === 0 && !$isTextNode(child)) {
      code.select(index, index);
      return;
    }
    if ($isTextNode(child) && size >= left) {
      child.select(left, left);
      return;
    }
    left -= size;
  }
  code.selectEnd();
}

export function registerHighlighting(editor: LexicalEditor): () => void {
  // Lexical 0.21 moves a caret that is outside a block into it when it highlights the block, so the caret is put back.
  let caret: Caret | null = null;
  const $putBack = () => {
    const saved = caret;
    caret = null;
    const selection = $getSelection();
    if (saved && $isRangeSelection(selection) && !sameCaret($caretOf(selection), saved)) $restoreCaret(saved);
  };
  const unregister = mergeRegister(
    editor.registerNodeTransform(CodeNode, (node) => {
      const selection = $getSelection();
      if ($isRangeSelection(selection) && !$findMatchingParent(selection.anchor.getNode(), (n) => n.is(node))) caret ??= $caretOf(selection);
    }),
    registerCodeHighlighting(editor, tokenizer),
    editor.registerUpdateListener(() => {
      if (caret) editor.update($putBack, { tag: "history-merge" });
    }),
  );
  // Registering highlights every block at once, before any commit, so the caret is put back right away.
  // A plugin that is removed before the next commit, as React's StrictMode does, then leaves no moved caret behind.
  editor.update($putBack, { tag: "history-merge", discrete: true });
  return unregister;
}

/** Highlights the code blocks of the surrounding Lexical editor, read-only ones included. */
export function CodeHighlightPlugin(): null {
  const [editor] = useLexicalComposerContext();
  useEffect(() => registerHighlighting(editor), [editor]);
  return null;
}
