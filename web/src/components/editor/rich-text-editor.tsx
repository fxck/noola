import { useCallback, useEffect, useState, type MutableRefObject } from "react";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { ListPlugin } from "@lexical/react/LexicalListPlugin";
import { LinkPlugin } from "@lexical/react/LexicalLinkPlugin";
import { MarkdownShortcutPlugin } from "@lexical/react/LexicalMarkdownShortcutPlugin";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { AutoFocusPlugin } from "@lexical/react/LexicalAutoFocusPlugin";
import { EditorRefPlugin } from "@lexical/react/LexicalEditorRefPlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $setSelection,
  $createParagraphNode,
  FORMAT_TEXT_COMMAND,
  SELECTION_CHANGE_COMMAND,
  COMMAND_PRIORITY_LOW,
  type TextFormatType,
  type ElementNode,
  type LexicalEditor,
  type EditorState,
} from "lexical";
import {
  $createHeadingNode,
  $isHeadingNode,
  $createQuoteNode,
  $isQuoteNode,
  type HeadingTagType,
} from "@lexical/rich-text";
import {
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_UNORDERED_LIST_COMMAND,
  REMOVE_LIST_COMMAND,
  $isListNode,
} from "@lexical/list";
import { $createCodeNode, $isCodeNode } from "@lexical/code";
import { $isLinkNode } from "@lexical/link";
import { $setBlocksType } from "@lexical/selection";
import { mergeRegister } from "@lexical/utils";
import {
  $convertFromMarkdownString,
  $convertToMarkdownString,
} from "@lexical/markdown";
import {
  Bold,
  Italic,
  Code,
  Heading1,
  Heading2,
  List,
  ListOrdered,
  Quote,
  SquareCode,
  Link2,
  FileCode,
} from "lucide-react";
import { EDITOR_NODES, MD_TRANSFORMERS, editorTheme, onEditorError } from "./config";
import { CodeHighlightPlugin } from "./code-highlight";
import { CodeLanguagePlugin } from "./code-language-picker";
import { LineShortcutsPlugin } from "./line-shortcuts";
import {
  OPEN_LINK_EDITOR_COMMAND,
  ToolbarButton,
  SelectionToolbar,
  LinkEditorPlugin,
} from "./plugins";
import { cn } from "@/lib/utils";

// The toolbar button primitive, the floating selection bubble, and the anchored
// link card live in ./plugins — shared with the inbox reply composer
// (inbox/chat-composer.tsx) so both surfaces format through one implementation.

// ── toolbar ────────────────────────────────────────────────────────────────
type Block = "paragraph" | "h1" | "h2" | "h3" | "ul" | "ol" | "quote" | "code";

// Marks the update that loads the Markdown source into the editor, so the source view doesn't read it back.
const SOURCE_TAG = "markdown-source";

/**
 * Loads the source into the editor, unless the editor already holds it.
 * The load leaves no selection, so the editor never takes the page's selection from the textarea.
 */
function loadSource(editor: LexicalEditor, markdown: string): void {
  if (editor.getEditorState().read(() => $convertToMarkdownString(MD_TRANSFORMERS)) === markdown) return;
  editor.update(
    () => {
      $convertFromMarkdownString(markdown, MD_TRANSFORMERS);
      $setSelection(null);
    },
    { tag: SOURCE_TAG },
  );
}

/** The formatting toolbar. With `source`, it also switches between the formatted view and the Markdown source. */
function Toolbar({ source }: { source?: { text: string | null; set: (text: string | null) => void } }) {
  const [editor] = useLexicalComposerContext();
  const [inline, setInline] = useState({ bold: false, italic: false, code: false });
  const [isLink, setIsLink] = useState(false);
  const [block, setBlock] = useState<Block>("paragraph");

  const sync = useCallback(() => {
    const sel = $getSelection();
    if (!$isRangeSelection(sel)) return;
    setInline({
      bold: sel.hasFormat("bold"),
      italic: sel.hasFormat("italic"),
      code: sel.hasFormat("code"),
    });
    const anchor = sel.anchor.getNode();
    setIsLink($isLinkNode(anchor) || $isLinkNode(anchor.getParent()));
    const el = anchor.getKey() === "root" ? anchor : anchor.getTopLevelElementOrThrow();
    let type: Block = "paragraph";
    if ($isHeadingNode(el)) type = el.getTag() as Block;
    else if ($isListNode(el)) type = el.getListType() === "number" ? "ol" : "ul";
    else if ($isQuoteNode(el)) type = "quote";
    else if ($isCodeNode(el)) type = "code";
    setBlock(type);
  }, []);

  useEffect(
    () =>
      mergeRegister(
        editor.registerUpdateListener(({ editorState }) => editorState.read(sync)),
        editor.registerCommand(
          SELECTION_CHANGE_COMMAND,
          () => {
            sync();
            return false;
          },
          COMMAND_PRIORITY_LOW,
        ),
      ),
    [editor, sync],
  );

  const format = (f: TextFormatType) => editor.dispatchCommand(FORMAT_TEXT_COMMAND, f);

  const setBlockType = (create: () => ElementNode) =>
    editor.update(() => {
      const sel = $getSelection();
      if ($isRangeSelection(sel)) $setBlocksType(sel, create);
    });

  const toHeading = (tag: HeadingTagType) =>
    setBlockType(() => (block === tag ? $createParagraphNode() : $createHeadingNode(tag)));
  const toQuote = () =>
    setBlockType(() => (block === "quote" ? $createParagraphNode() : $createQuoteNode()));
  const toCode = () =>
    setBlockType(() => (block === "code" ? $createParagraphNode() : $createCodeNode()));
  const toBullet = () =>
    editor.dispatchCommand(
      block === "ul" ? REMOVE_LIST_COMMAND : INSERT_UNORDERED_LIST_COMMAND,
      undefined,
    );
  const toNumber = () =>
    editor.dispatchCommand(
      block === "ol" ? REMOVE_LIST_COMMAND : INSERT_ORDERED_LIST_COMMAND,
      undefined,
    );
  const openLink = (e: React.MouseEvent<HTMLButtonElement>) =>
    editor.dispatchCommand(OPEN_LINK_EDITOR_COMMAND, e.currentTarget.getBoundingClientRect());

  const toggleSource = () => {
    if (!source) return;
    if (source.text === null) {
      source.set(editor.getEditorState().read(() => $convertToMarkdownString(MD_TRANSFORMERS)));
      return;
    }
    loadSource(editor, source.text);
    source.set(null);
  };
  const sourceButton = source && (
    <button
      type="button"
      onClick={toggleSource}
      aria-pressed={source.text !== null}
      title={source.text !== null ? "Back to the formatted view" : "Edit the Markdown source"}
      className={cn(
        "ml-auto inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs transition-colors",
        source.text !== null ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
      )}
    >
      <FileCode className="size-3.5" /> Markdown
    </button>
  );
  // The bar spans the editor, and its buttons line up with the text column below.
  const bar = "sticky top-0 z-20 shrink-0 border-b bg-background py-1.5";
  const row = "mx-auto flex w-full max-w-[72ch] flex-wrap items-center gap-0.5 px-5 text-base";
  if (source?.text != null) {
    return (
      <div className={bar}>
        <div className={row}>{sourceButton}</div>
      </div>
    );
  }

  return (
    <div className={bar}>
      <div className={row}>
        <ToolbarButton label="Bold" active={inline.bold} onClick={() => format("bold")}>
          <Bold />
        </ToolbarButton>
        <ToolbarButton label="Italic" active={inline.italic} onClick={() => format("italic")}>
          <Italic />
        </ToolbarButton>
        <ToolbarButton label="Inline code" active={inline.code} onClick={() => format("code")}>
          <Code />
        </ToolbarButton>
        <span className="mx-1 h-4 w-px bg-border" />
        <ToolbarButton label="Heading 1" active={block === "h1"} onClick={() => toHeading("h1")}>
          <Heading1 />
        </ToolbarButton>
        <ToolbarButton label="Heading 2" active={block === "h2"} onClick={() => toHeading("h2")}>
          <Heading2 />
        </ToolbarButton>
        <ToolbarButton label="Bulleted list" active={block === "ul"} onClick={toBullet}>
          <List />
        </ToolbarButton>
        <ToolbarButton label="Numbered list" active={block === "ol"} onClick={toNumber}>
          <ListOrdered />
        </ToolbarButton>
        <ToolbarButton label="Quote" active={block === "quote"} onClick={toQuote}>
          <Quote />
        </ToolbarButton>
        <ToolbarButton label="Code block" active={block === "code"} onClick={toCode}>
          <SquareCode />
        </ToolbarButton>
        <span className="mx-1 h-4 w-px bg-border" />
        <ToolbarButton label="Insert link" active={isLink} onClick={openLink}>
          <Link2 />
        </ToolbarButton>
        {sourceButton}
      </div>
    </div>
  );
}

/** The article's Markdown as text. Changes that reach the hidden editor from elsewhere, such as a translation, refresh it. */
function MarkdownSource({ text, onEdit, minHeight }: { text: string; onEdit: (text: string, typed: boolean) => void; minHeight: number }) {
  const [editor] = useLexicalComposerContext();
  const [editable, setEditable] = useState(() => editor.isEditable());

  useEffect(
    () =>
      mergeRegister(
        editor.registerEditableListener(setEditable),
        editor.registerUpdateListener(({ tags, dirtyElements, dirtyLeaves, editorState }) => {
          if (tags.has(SOURCE_TAG) || (!dirtyElements.size && !dirtyLeaves.size)) return;
          onEdit(editorState.read(() => $convertToMarkdownString(MD_TRANSFORMERS)), false);
        }),
      ),
    [editor, onEdit],
  );
  // `ch` is measured in the body font here, so the column is as wide as the formatted view's.
  return (
    <div className="mx-auto w-full max-w-[72ch] px-6 py-6 text-base">
      <textarea
        aria-label="Markdown source"
        value={text}
        readOnly={!editable}
        onChange={(e) => onEdit(e.target.value, true)}
        // The editor takes the typed source when the textarea loses focus, so a translation or an undo works on it.
        onBlur={(e) => loadSource(editor, e.target.value)}
        spellCheck={false}
        className="block w-full resize-none bg-transparent font-mono text-sm leading-relaxed text-foreground field-sizing-content focus:outline-none"
        style={{ minHeight: minHeight - 48 }}
      />
    </div>
  );
}

/** Replace the editor's content as one step that Ctrl+Z undoes, and return the Markdown that the undo restores. */
export function setEditorMarkdown(editor: LexicalEditor, markdown: string): string {
  // History records only states it has seen, and an editor nobody touched has shown it none.
  editor.update(() => $getRoot().markDirty(), { tag: "history-merge", discrete: true });
  const before = editor.getEditorState().read(() => $convertToMarkdownString(MD_TRANSFORMERS));
  editor.update(() => $convertFromMarkdownString(markdown, MD_TRANSFORMERS), { discrete: true });
  return before;
}

// ── editor ───────────────────────────────────────────────────────────────────
/**
 * A Dropbox-Paper/Medium-grade rich-text editor on installed Lexical. Type
 * Markdown shortcuts (`## `, `- `, `> `, ``` ) at the start of any line, or use the toolbar.
 * Content is serialized to Markdown via {@link onChange}. Read the same Markdown back with
 * <ArticleBody> for a pixel-identical render.
 */
export function RichTextEditor({
  initialMarkdown = "",
  onChange,
  placeholder = "Write…",
  ariaLabel = "Editor",
  autoFocus = false,
  fill = false,
  toolbar = true,
  minHeight = 240,
  className,
  editorRef,
  markdownToggle = false,
}: {
  initialMarkdown?: string;
  onChange?: (markdown: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  autoFocus?: boolean;
  /** Fill the parent's height (flex child) instead of sizing to content. */
  fill?: boolean;
  /** Hides the fixed toolbar. The selection toolbar and the Markdown shortcuts still format. */
  toolbar?: boolean;
  minHeight?: number;
  className?: string;
  /** Lets the owner replace the content as one step that Ctrl+Z undoes. */
  editorRef?: MutableRefObject<LexicalEditor | null>;
  /** Adds a toolbar switch to the Markdown source. */
  markdownToggle?: boolean;
}) {
  const [source, setSource] = useState<string | null>(null);
  const editSource = useCallback(
    (text: string, typed: boolean) => {
      setSource(text);
      if (typed) onChange?.(text);
    },
    [onChange],
  );
  const initialConfig = {
    namespace: "noola-rich",
    theme: editorTheme,
    nodes: [...EDITOR_NODES],
    onError: onEditorError,
    editorState: () => $convertFromMarkdownString(initialMarkdown, MD_TRANSFORMERS),
  };

  const handleChange = useCallback(
    (_state: EditorState, editor: LexicalEditor) => {
      if (!onChange) return;
      editor.read(() => onChange($convertToMarkdownString(MD_TRANSFORMERS)));
    },
    [onChange],
  );

  return (
    <LexicalComposer initialConfig={initialConfig}>
      {/* Borderless document canvas — the writing surface reads as a page, not a
          boxed input. The only chrome is the toolbar's own bottom hairline. */}
      <div
        className={cn("flex flex-col bg-background", fill && "min-h-0 flex-1", className)}
      >
        {toolbar && <Toolbar source={markdownToggle ? { text: source, set: setSource } : undefined} />}
        {source !== null && <MarkdownSource text={source} onEdit={editSource} minHeight={minHeight} />}
        <div className={cn("relative", fill ? "min-h-0 flex-1 overflow-y-auto" : "", source !== null && "hidden")}>
          <RichTextPlugin
            contentEditable={
              <ContentEditable
                aria-label={ariaLabel}
                // Cap the measure to ~72ch and center it so long lines don't sprawl.
                className={cn(
                  "mx-auto w-full max-w-[72ch] px-6 py-6 text-base leading-relaxed focus:outline-none",
                  fill && "h-full",
                )}
                style={fill ? undefined : { minHeight }}
              />
            }
            placeholder={
              <div className="pointer-events-none absolute inset-x-0 top-6">
                <div className="mx-auto w-full max-w-[72ch] px-6 text-base text-muted-foreground">
                  {placeholder}
                </div>
              </div>
            }
            ErrorBoundary={LexicalErrorBoundary}
          />
          <HistoryPlugin />
          <ListPlugin />
          <CodeHighlightPlugin />
          <CodeLanguagePlugin />
          <LineShortcutsPlugin />
          <LinkPlugin />
          <MarkdownShortcutPlugin transformers={MD_TRANSFORMERS} />
          <OnChangePlugin onChange={handleChange} ignoreSelectionChange />
          <SelectionToolbar />
          <LinkEditorPlugin />
          {autoFocus && <AutoFocusPlugin />}
          {editorRef && <EditorRefPlugin editorRef={editorRef} />}
        </div>
      </div>
    </LexicalComposer>
  );
}
