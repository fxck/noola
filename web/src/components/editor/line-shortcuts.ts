import { useEffect } from "react";
import {
  $createParagraphNode,
  $getNodeByKey,
  $getSelection,
  $isLineBreakNode,
  $isParagraphNode,
  $isRangeSelection,
  $isRootOrShadowRoot,
  $isTextNode,
  COMMAND_PRIORITY_HIGH,
  KEY_ENTER_COMMAND,
  type ElementNode,
  type LexicalEditor,
  type LexicalNode,
  type ParagraphNode,
} from "lexical";
import { $createCodeNode } from "@lexical/code";
import { $createHeadingNode, $createQuoteNode } from "@lexical/rich-text";
import { $createListItemNode, $createListNode, $isListNode } from "@lexical/list";
import { mergeRegister } from "@lexical/utils";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";

// Lexical's Markdown shortcuts work only at the start of a paragraph. These also work after a Shift+Enter line break.
const MARKER = /^(#{1,3}|[-*+]|\d{1,9}\.|>|```([\w+#.-]*)) $/;
const FENCE_LINE = /^\s*```([\w+#.-]*)\s*$/;

/** The block that a line-start marker such as "## " or "```yaml " stands for. */
function blockFor(marker: string, language?: string): ElementNode {
  if (marker.startsWith("```")) return $createCodeNode(language || undefined);
  if (marker.startsWith("#")) return $createHeadingNode(`h${marker.length}` as "h1" | "h2" | "h3");
  if (marker === ">") return $createQuoteNode();
  const numbered = /^\d/.test(marker);
  const list = $createListNode(numbered ? "number" : "bullet", numbered ? Number.parseInt(marker, 10) : undefined);
  return list.append($createListItemNode());
}

/** The paragraph and the first node of the caret's line, when the caret is in a top-level paragraph. */
function $lineAt(node: LexicalNode): { paragraph: ParagraphNode; first: LexicalNode } | null {
  const paragraph = node.getParent();
  if (!$isParagraphNode(paragraph) || !$isRootOrShadowRoot(paragraph.getParent())) return null;
  let first = node;
  for (let prev = node.getPreviousSibling(); prev && !$isLineBreakNode(prev); prev = prev.getPreviousSibling()) first = prev;
  return { paragraph, first };
}

/**
 * Turns the line that starts at `first` into `block`, after cutting `markerLength` characters off its start.
 * The lines before it stay in the paragraph, and the lines after it go to a new paragraph.
 */
function $lineToBlock(paragraph: ParagraphNode, first: LexicalNode, markerLength: number, block: ElementNode): void {
  const before = first.getPreviousSibling();
  const line: LexicalNode[] = [];
  let next: LexicalNode | null = first;
  for (; next && !$isLineBreakNode(next); next = next.getNextSibling()) line.push(next);
  const rest = next ? next.getNextSiblings() : [];
  next?.remove();

  let cut = markerLength;
  for (const node of [...line]) {
    if (cut <= 0 || !$isTextNode(node)) break;
    const text = node.getTextContent();
    if (text.length <= cut) {
      cut -= text.length;
      node.remove();
      line.shift();
    } else {
      // Splitting gives the rest a new node, so Lexical's own shortcut, queued for the same keystroke, finds nothing to change.
      const [marker, tail] = node.splitText(cut);
      marker.remove();
      line[line.indexOf(node)] = tail;
      cut = 0;
    }
  }

  const target = $isListNode(block) ? (block.getFirstChild() as ElementNode) : block;
  target.append(...line);
  paragraph.insertAfter(block);
  if (rest.length) block.insertAfter($createParagraphNode().append(...rest));
  if (before) before.remove();
  if ($isParagraphNode(paragraph) && paragraph.getChildrenSize() === 0) paragraph.remove();
  target.selectStart();
}

/** Converts a line-start marker typed after a line break, once its space is typed at `offset`. */
function $onTyped(editor: LexicalEditor, nodeKey: string, offset: number): void {
  const node = $getNodeByKey(nodeKey);
  if (!$isTextNode(node) || !$isLineBreakNode(node.getPreviousSibling())) return;
  const typed = node.getTextContent().slice(0, offset);
  const match = MARKER.exec(typed);
  const at = $lineAt(node);
  if (!match || !at || !editor.isEditable()) return;
  $lineToBlock(at.paragraph, at.first, typed.length, blockFor(match[1], match[2]));
}

/** Starts a code block when Enter is pressed at the end of a line that holds only a fence such as "```yaml". */
function $onEnter(): boolean {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
  const node = selection.anchor.getNode();
  if (!$isTextNode(node) || selection.anchor.offset !== node.getTextContentSize()) return false;
  const after = node.getNextSibling();
  if (after && !$isLineBreakNode(after)) return false;
  const at = $lineAt(node);
  if (!at) return false;
  let text = "";
  for (let n: LexicalNode | null = at.first; n && n !== after; n = n.getNextSibling()) text += n.getTextContent();
  const fence = FENCE_LINE.exec(text);
  if (!fence) return false;
  $lineToBlock(at.paragraph, at.first, text.length, blockFor("```", fence[1]));
  return true;
}

export function registerLineShortcuts(editor: LexicalEditor): () => void {
  return mergeRegister(
    editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event: KeyboardEvent | null) => {
        if (event && (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey)) return false;
        if (!editor.isEditable() || !$onEnter()) return false;
        event?.preventDefault();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    ),
    editor.registerUpdateListener(({ tags, dirtyLeaves, editorState, prevEditorState }) => {
      if (tags.has("historic") || tags.has("collaboration") || dirtyLeaves.size !== 1 || editor.isComposing()) return;
      const caret = editorState.read(() => {
        const selection = $getSelection();
        return $isRangeSelection(selection) && selection.isCollapsed() ? { key: selection.anchor.key, offset: selection.anchor.offset } : null;
      });
      if (!caret || !dirtyLeaves.has(caret.key)) return;
      // Only a single character typed at the caret counts, so a paste or an undo never converts a line.
      const prevOffset = prevEditorState.read(() => {
        const selection = $getSelection();
        return $isRangeSelection(selection) && selection.anchor.key === caret.key ? selection.anchor.offset : null;
      });
      if (prevOffset !== caret.offset - 1) return;
      editor.update(() => $onTyped(editor, caret.key, caret.offset));
    }),
  );
}

/** Markdown block shortcuts at the start of any line, and ``` with Enter for a code block. */
export function LineShortcutsPlugin(): null {
  const [editor] = useLexicalComposerContext();
  useEffect(() => registerLineShortcuts(editor), [editor]);
  return null;
}
