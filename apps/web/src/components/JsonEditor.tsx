import { useMemo, useRef, type KeyboardEvent } from "react";
import { classNames } from "../lib/format";

export function JsonEditor({
  value,
  onChange,
  error,
  height = 520,
  label = "Plan JSON",
  readOnly = false,
}: {
  value: string;
  onChange?: (value: string) => void;
  error?: string | null;
  height?: number;
  label?: string;
  readOnly?: boolean;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLPreElement>(null);
  const lineCount = useMemo(() => value.split("\n").length, [value]);

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (readOnly || event.key !== "Tab") return;
    event.preventDefault();
    const textarea = event.currentTarget;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const next = `${value.slice(0, start)}  ${value.slice(end)}`;
    onChange?.(next);
    requestAnimationFrame(() => {
      textarea.selectionStart = textarea.selectionEnd = start + 2;
    });
  }

  return (
    <div className={classNames("json-editor", error && "json-editor-invalid")}>
      <pre ref={gutterRef} className="json-gutter" aria-hidden="true">
        {Array.from({ length: lineCount }, (_, index) => String(index + 1)).join("\n")}
      </pre>
      <textarea
        ref={textareaRef}
        className="json-textarea"
        value={value}
        onChange={(event) => onChange?.(event.target.value)}
        onScroll={(event) => {
          if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop;
        }}
        onKeyDown={handleKeyDown}
        style={{ height }}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        wrap="off"
        aria-label={label}
        aria-invalid={Boolean(error)}
        readOnly={readOnly}
      />
    </div>
  );
}
