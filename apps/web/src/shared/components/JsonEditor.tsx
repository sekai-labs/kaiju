import { useEffect, useMemo, useRef } from "react";
import { basicSetup } from "codemirror";
import { Annotation, Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { defaultKeymap, indentWithTab } from "@codemirror/commands";
import { json, jsonParseLinter } from "@codemirror/lang-json";
import { autocompletion, type Completion, type CompletionContext } from "@codemirror/autocomplete";
import { linter, lintGutter } from "@codemirror/lint";

type JsonSchema = Record<string, unknown>;

const externalChange = Annotation.define<boolean>();

function collectCompletions(schema: JsonSchema | null): Completion[] {
  if (!schema) return [];
  const seen = new Map<string, Completion>();
  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== "object" || depth > 6) return;
    const value = node as Record<string, unknown>;
    const properties = value.properties;
    if (properties && typeof properties === "object") {
      for (const [key, child] of Object.entries(properties as Record<string, unknown>)) {
        if (!seen.has(key)) {
          const detail =
            child && typeof child === "object" && "type" in child
              ? String((child as Record<string, unknown>).type)
              : undefined;
          const description =
            child && typeof child === "object" && "description" in child
              ? String((child as Record<string, unknown>).description)
              : undefined;
          seen.set(key, { label: key, type: "property", detail, info: description });
        }
        visit(child, depth + 1);
      }
    }
    const items = value.items;
    if (items) visit(items, depth + 1);
    const variants = value.anyOf ?? value.oneOf;
    if (Array.isArray(variants)) variants.forEach((variant) => visit(variant, depth + 1));
  };
  visit(schema, 0);
  return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label));
}

function completionSource(completions: Completion[]) {
  return (context: CompletionContext) => {
    const word = context.matchBefore(/[\w$-]*/);
    if (!word || (word.from === word.to && !context.explicit)) return null;
    return { from: word.from, options: completions };
  };
}

const darkTheme = EditorView.theme(
  {
    "&": { height: "100%", backgroundColor: "transparent", color: "#e6edf7" },
    ".cm-scroller": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", lineHeight: "1.55" },
    ".cm-content": { padding: "12px 0", caretColor: "#f0a03c" },
    ".cm-gutters": { backgroundColor: "transparent", color: "#5b6b82", border: "none" },
    ".cm-activeLine": { backgroundColor: "rgba(255,255,255,0.025)" },
    ".cm-activeLineGutter": { backgroundColor: "rgba(255,255,255,0.035)", color: "#9fb0c7" },
    "&.cm-focused": { outline: "none" },
    ".cm-selectionBackground, ::selection": { backgroundColor: "rgba(240,160,60,0.22) !important" },
    ".cm-tooltip": {
      backgroundColor: "#0d131d",
      border: "1px solid #2b3a50",
      color: "#e6edf7",
      borderRadius: "8px",
    },
    ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "#243247", color: "#fff" },
    ".cm-diagnostic-error": { borderLeft: "3px solid #f87171", paddingLeft: "8px" },
    ".cm-lintRange-error": { backgroundImage: "none", textDecoration: "underline wavy #f87171" },
  },
  { dark: true },
);

export function JsonEditor({
  value,
  onChange,
  error,
  height = 520,
  label = "Plan JSON",
  readOnly = false,
  schema = null,
}: {
  value: string;
  onChange?: (value: string) => void;
  error?: string | null;
  height?: number;
  label?: string;
  readOnly?: boolean;
  schema?: JsonSchema | null;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const completionCompartment = useRef(new Compartment()).current;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const completions = useMemo(() => collectCompletions(schema), [schema]);

  function completionExtension(items: Completion[]): Extension {
    if (items.length === 0) return [];
    return autocompletion({ override: [completionSource(items)], activateOnTyping: true });
  }

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const extensions: Extension[] = [
      basicSetup,
      json(),
      lintGutter(),
      linter(jsonParseLinter()),
      darkTheme,
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ "aria-label": label }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !update.transactions.some((tr) => tr.annotation(externalChange))) {
          onChangeRef.current?.(update.state.doc.toString());
        }
      }),
      keymap.of([...defaultKeymap, indentWithTab]),
      EditorState.readOnly.of(readOnly),
      completionCompartment.of(completionExtension(completions)),
    ];
    const view = new EditorView({
      state: EditorState.create({ doc: value, extensions }),
      parent: host,
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // The editor is created once; value/read-only/completions are reconfigured separately.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readOnly, label]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: completionCompartment.reconfigure(completionExtension(completions)) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [completions]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    const anchor = Math.min(view.state.selection.main.head, value.length);
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
      selection: { anchor },
      annotations: externalChange.of(true),
    });
  }, [value]);

  return (
    <div
      className={`relative overflow-hidden rounded-xl border bg-[#0b111a] font-mono text-[13px] shadow-inner ${
        error ? "border-red-500/70 ring-1 ring-red-500/30" : "border-[#263449] focus-within:border-amber-500/60"
      }`}
      style={{ height }}
    >
      <div ref={hostRef} className="h-full" />
      {error && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 border-t border-red-500/30 bg-red-950/80 px-3 py-1.5 text-[11px] text-red-300">
          {error}
        </div>
      )}
    </div>
  );
}
