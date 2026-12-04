import { useEffect, useRef, useState } from "react";
import { Button, Input } from "./ui";
import { Icon } from "./Icon";

interface Row {
  id: number;
  key: string;
  value: string;
}

function toRows(record: Record<string, string>, startId = 1): Row[] {
  return Object.entries(record).map(([key, value], index) => ({ id: startId + index, key, value }));
}

function toRecord(rows: Row[]): Record<string, string> {
  const record: Record<string, string> = {};
  for (const row of rows) {
    if (row.key.trim()) record[row.key.trim()] = row.value;
  }
  return record;
}

export function KeyValueEditor({
  value,
  onChange,
  keyPlaceholder = "KEY",
  valuePlaceholder = "value",
  addLabel = "Add variable",
  ariaLabel = "Key-value entries",
}: {
  value: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  addLabel?: string;
  ariaLabel?: string;
}) {
  const [rows, setRows] = useState<Row[]>(() => toRows(value));
  const nextId = useRef(rows.length + 1);
  const pushed = useRef(JSON.stringify(value));

  useEffect(() => {
    const serialized = JSON.stringify(value);
    if (serialized !== pushed.current) {
      const next = toRows(value, nextId.current);
      nextId.current += next.length + 1;
      setRows(next);
      pushed.current = serialized;
    }
  }, [value]);

  function emit(nextRows: Row[]) {
    setRows(nextRows);
    const record = toRecord(nextRows);
    pushed.current = JSON.stringify(record);
    onChange(record);
  }

  function update(id: number, patch: Partial<Row>) {
    emit(rows.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  }

  function add() {
    const id = nextId.current++;
    setRows((current) => [...current, { id, key: "", value: "" }]);
  }

  return (
    <div className="kv-editor" role="group" aria-label={ariaLabel}>
      {rows.length === 0 && <p className="muted kv-empty">None defined.</p>}
      {rows.map((row) => (
        <div className="kv-row" key={row.id}>
          <Input
            aria-label={`${keyPlaceholder} name`}
            placeholder={keyPlaceholder}
            value={row.key}
            onChange={(event) => update(row.id, { key: event.target.value })}
            className="kv-key mono"
          />
          <Input
            aria-label={`Value for ${row.key || keyPlaceholder}`}
            placeholder={valuePlaceholder}
            value={row.value}
            onChange={(event) => update(row.id, { value: event.target.value })}
            className="kv-value mono"
          />
          <button
            type="button"
            className="icon-btn"
            aria-label={`Remove ${row.key || "entry"}`}
            onClick={() => emit(rows.filter((candidate) => candidate.id !== row.id))}
          >
            <Icon name="trash" size={14} />
          </button>
        </div>
      ))}
      <Button size="sm" variant="ghost" icon={<Icon name="plus" size={13} />} onClick={add}>
        {addLabel}
      </Button>
    </div>
  );
}
