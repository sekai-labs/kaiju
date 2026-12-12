import { useState, type FormEvent } from "react";
import { api, errorMessage } from "../../../shared/api/client";
import type { Annotation } from "../../../shared/api/types";
import { Button, Field, FormError, Input, Panel, Textarea } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { formatDateTime, formatRelative } from "../../../shared/lib/format";

function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function AnnotationsPanel({
  runId,
  annotations,
  defaultTs,
  onAdded,
}: {
  runId: string;
  annotations: Annotation[];
  defaultTs: string | null;
  onAdded: (annotation: Annotation) => void;
}) {
  const [text, setText] = useState("");
  const [ts, setTs] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!text.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const annotation = await api.addAnnotation(runId, {
        text: text.trim(),
        ...(ts ? { ts: new Date(ts).toISOString() } : {}),
      });
      onAdded(annotation);
      setText("");
      setTs("");
    } catch (cause) {
      setError(cause);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Panel title="Annotations" subtitle="Mark deploys, incidents and observations on this run's timeline.">
      <div className="annotations-grid">
        <div>
          {annotations.length === 0 ? (
            <p className="muted annotations-empty">No annotations yet.</p>
          ) : (
            <ol className="annotation-list">
              {annotations.map((annotation) => (
                <li key={annotation.id}>
                  <span className="annotation-dot" aria-hidden="true" />
                  <div>
                    <div className="annotation-meta">
                      <time dateTime={annotation.ts} className="mono">{formatDateTime(annotation.ts)}</time>
                      <span className="muted">{formatRelative(annotation.ts)}</span>
                    </div>
                    <p className="annotation-text">{annotation.text}</p>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>

        <form className="annotation-form" onSubmit={submit}>
          {error !== null && <FormError>{errorMessage(error)}</FormError>}
          <Field label="Note" htmlFor="annotation-text" required hint="Up to 5,000 characters.">
            <Textarea
              id="annotation-text"
              value={text}
              onChange={(event) => setText(event.target.value)}
              rows={3}
              maxLength={5000}
              placeholder="Deployed api@1f3c2a; latency step change correlates with cache flush."
              required
            />
          </Field>
          <Field label="Timestamp" htmlFor="annotation-ts" hint={`Optional. Defaults to run start${defaultTs ? ` (${formatDateTime(defaultTs)})` : ""}.`}>
            <Input
              id="annotation-ts"
              type="datetime-local"
              value={ts || toLocalInput(defaultTs)}
              onChange={(event) => setTs(event.target.value)}
            />
          </Field>
          <Button type="submit" variant="primary" size="sm" loading={saving} disabled={!text.trim()} icon={<Icon name="plus" size={14} />}>
            Add annotation
          </Button>
        </form>
      </div>
    </Panel>
  );
}
