import { useCallback, useEffect, useState } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $createParagraphNode, $createTextNode, $getNodeByKey, $getSelection, $isRangeSelection, COMMAND_PRIORITY_LOW, SELECTION_CHANGE_COMMAND } from "lexical";
import { $isCodeHighlightNode, $isCodeNode } from "@lexical/code";
import { $findMatchingParent, mergeRegister } from "@lexical/utils";

// Values are Prism language names, which a picked language is stored as.
const LANGUAGES: [value: string, label: string][] = [
  ["", "Plain text"], ["yaml", "YAML"], ["bash", "Bash"], ["json", "JSON"], ["js", "JavaScript"], ["typescript", "TypeScript"],
  ["jsx", "JSX"], ["tsx", "TSX"], ["py", "Python"], ["go", "Go"], ["php", "PHP"], ["sql", "SQL"], ["dockerfile", "Dockerfile"],
  ["nginx", "nginx"], ["toml", "TOML"], ["ini", "INI"], ["diff", "Diff"], ["css", "CSS"], ["html", "HTML"], ["markdown", "Markdown"],
  ["java", "Java"], ["c", "C"], ["cpp", "C++"], ["rust", "Rust"],
];
const REMOVE = "__remove__";

// Other names for a language in the list, so a block written as ```javascript shows "JavaScript".
const SAME_AS: Record<string, string> = {
  javascript: "js", python: "py", ts: "typescript", sh: "bash", shell: "bash", zsh: "bash", yml: "yaml", golang: "go",
  docker: "dockerfile", md: "markdown", text: "", txt: "", plain: "", plaintext: "",
};

/** The list entry for a stored language, or the stored name when the list has no entry for it. */
function entryFor(language: string): string {
  const lower = language.toLowerCase();
  const value = SAME_AS[lower] ?? lower;
  return LANGUAGES.some(([v]) => v === value) ? value : language;
}

interface ActiveBlock {
  key: string;
  language: string;
  top: number;
  right: number;
}

/**
 * Shows a language select at the top right of the code block that the caret is in.
 * The select also turns the block back into text. It is placed in the editor's positioned wrapper, the parent of the content element.
 */
export function CodeLanguagePlugin() {
  const [editor] = useLexicalComposerContext();
  const [block, setBlock] = useState<ActiveBlock | null>(null);
  // The select shows only while the editor or the select itself has focus.
  const [focused, setFocused] = useState(false);

  const refresh = useCallback(() => {
    const found = editor.getEditorState().read(() => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection)) return null;
      const code = $findMatchingParent(selection.anchor.getNode(), $isCodeNode);
      return $isCodeNode(code) ? { key: code.getKey(), language: code.getLanguage() ?? "" } : null;
    });
    const root = editor.getRootElement();
    const wrapper = root?.parentElement;
    const element = found ? editor.getElementByKey(found.key) : null;
    if (!found || !root || !wrapper || !element || !editor.isEditable()) {
      setBlock(null);
      return;
    }
    const rect = element.getBoundingClientRect();
    const view = root.getBoundingClientRect();
    const box = wrapper.getBoundingClientRect();
    // The select is placed on the block's top edge, so it is hidden when that edge is scrolled out of the editor.
    if (rect.top < view.top - 4 || rect.top > view.bottom - 24) {
      setBlock(null);
      return;
    }
    setBlock({ ...found, top: rect.top - box.top + 6, right: box.right - rect.right + 6 });
  }, [editor]);

  useEffect(() => {
    let detach = () => {};
    return mergeRegister(
      editor.registerUpdateListener(() => refresh()),
      editor.registerEditableListener(() => refresh()),
      editor.registerCommand(SELECTION_CHANGE_COMMAND, () => {
        refresh();
        return false;
      }, COMMAND_PRIORITY_LOW),
      editor.registerRootListener((root) => {
        detach();
        const wrapper = root?.parentElement;
        if (!root || !wrapper) return;
        const onFocusIn = () => setFocused(true);
        const onFocusOut = (e: FocusEvent) => setFocused(wrapper.contains(e.relatedTarget as Node | null));
        root.addEventListener("scroll", refresh, { passive: true });
        wrapper.addEventListener("focusin", onFocusIn);
        wrapper.addEventListener("focusout", onFocusOut);
        window.addEventListener("resize", refresh);
        setFocused(wrapper.contains(document.activeElement));
        detach = () => {
          root.removeEventListener("scroll", refresh);
          wrapper.removeEventListener("focusin", onFocusIn);
          wrapper.removeEventListener("focusout", onFocusOut);
          window.removeEventListener("resize", refresh);
        };
      }),
      () => detach(),
    );
  }, [editor, refresh]);

  if (!block || !focused) return null;
  const selected = entryFor(block.language);
  const known = LANGUAGES.some(([value]) => value === selected);

  const choose = (value: string) => {
    editor.update(() => {
      const code = $getNodeByKey(block.key);
      if (!$isCodeNode(code)) return;
      if (value !== REMOVE) {
        code.setLanguage(value);
        return;
      }
      const paragraph = $createParagraphNode();
      for (const child of code.getChildren()) paragraph.append($isCodeHighlightNode(child) ? $createTextNode(child.getTextContent()) : child);
      code.replace(paragraph);
      paragraph.selectEnd();
    });
    editor.focus();
  };

  return (
    <select
      aria-label="Code block language"
      value={selected}
      onChange={(e) => choose(e.target.value)}
      className="absolute z-10 h-6 rounded border bg-background px-1 text-xs text-muted-foreground shadow-sm hover:text-foreground focus:outline-none"
      style={{ top: block.top, right: block.right }}
    >
      {!known && <option value={block.language}>{block.language}</option>}
      {LANGUAGES.map(([value, label]) => (
        <option key={value} value={value}>
          {label}
        </option>
      ))}
      <option value={REMOVE}>Remove code block</option>
    </select>
  );
}
