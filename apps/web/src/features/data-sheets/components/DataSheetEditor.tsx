import { useState } from "react";
import { api, errorMessage } from "../../../shared/api/client";
import type { DataSheetDto, DataSheetRowData } from "../../../shared/api/types";
import { Button, Field, FormError, Input, InlineNotice, Modal, Textarea } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";

const MAX_BYTES = 5 * 1024 * 1024;

function nextColumnName(columns: string[]): string {
  let index = columns.length + 1;
  while (columns.includes(`column_${index}`)) index += 1;
  return `column_${index}`;
}

export function DataSheetEditor({
  sheet,
  onSaved,
  onDeleted,
}: {
  sheet: DataSheetDto | null;
  onSaved: (sheet: DataSheetDto) => void;
  onDeleted: () => void;
}) {
  const [name, setName] = useState(sheet?.name ?? "");
  const [description, setDescription] = useState(sheet?.description ?? "");
  const [columns, setColumns] = useState<string[]>(sheet?.columns ?? ["column_1"]);
  const [rows, setRows] = useState<DataSheetRowData[]>(sheet?.rows ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importName, setImportName] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const isNew = !sheet;

  function renameColumn(index: number, next: string) {
    const previous = columns[index];
    if (previous === undefined || previous === next) return;
    setColumns((current) => current.map((column, i) => (i === index ? next : column)));
    setRows((current) =>
      current.map((row) => {
        const copy: DataSheetRowData = { ...row };
        const value = copy[previous] ?? null;
        delete copy[previous];
        copy[next] = value;
        return copy;
      }),
    );
    setSaved(null);
  }

  function addColumn() {
    const column = nextColumnName(columns);
    setColumns((current) => [...current, column]);
    setRows((current) => current.map((row) => ({ ...row, [column]: null })));
    setSaved(null);
  }

  function removeColumn(index: number) {
    if (columns.length <= 1) return;
    const column = columns[index];
    setColumns((current) => current.filter((_, i) => i !== index));
    setRows((current) =>
      current.map((row) => {
        const copy: DataSheetRowData = { ...row };
        delete copy[column];
        return copy;
      }),
    );
    setSaved(null);
  }

  function addRow() {
    setRows((current) => [
      ...current,
      Object.fromEntries(columns.map((column) => [column, null])),
    ]);
    setSaved(null);
  }

  function removeRow(index: number) {
    setRows((current) => current.filter((_, i) => i !== index));
    setSaved(null);
  }

  function setCell(rowIndex: number, column: string, value: string) {
    setRows((current) =>
      current.map((row, index) =>
        index === rowIndex ? { ...row, [column]: value === "" ? null : value } : row,
      ),
    );
    setSaved(null);
  }

  function payload(): { name: string; description: string; columns: string[]; rows: DataSheetRowData[] } | null {
    const trimmed = columns.map((column) => column.trim());
    if (trimmed.some((column) => column.length === 0)) {
      setError(new Error("Every column needs a name."));
      return null;
    }
    if (new Set(trimmed).size !== trimmed.length) {
      setError(new Error("Column names must be unique."));
      return null;
    }
    if (rows.length > 10_000) {
      setError(new Error("A data sheet can contain at most 10,000 rows."));
      return null;
    }
    const normalizedRows = rows.map((row) => {
      const next: DataSheetRowData = {};
      for (const [index, column] of columns.entries()) next[trimmed[index]!] = row[column] ?? null;
      return next;
    });
    const body = {
      name: name.trim(),
      description: description.trim(),
      columns: trimmed,
      rows: normalizedRows,
    };
    if (new TextEncoder().encode(JSON.stringify({ columns: body.columns, rows: body.rows })).length > MAX_BYTES) {
      setError(new Error("Data sheet exceeds the 5 MB limit."));
      return null;
    }
    return body;
  }

  async function save() {
    setError(null);
    setSaved(null);
    const body = payload();
    if (!body) return;
    if (!body.name) {
      setError(new Error("Name is required."));
      return;
    }
    setSaving(true);
    try {
      const result = sheet
        ? await api.updateDataSheet(sheet.id, body)
        : await api.createDataSheet(body);
      setSaved(sheet ? "Data sheet saved." : "Data sheet created.");
      onSaved(result);
    } catch (cause) {
      setError(cause);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!sheet) return;
    setDeleting(true);
    setError(null);
    try {
      await api.deleteDataSheet(sheet.id);
      setDeleteOpen(false);
      onDeleted();
    } catch (cause) {
      setError(cause);
    } finally {
      setDeleting(false);
    }
  }

  async function readImportFile(file: File) {
    setImportError(null);
    if (file.size > MAX_BYTES) {
      setImportError("CSV must be 5 MB or smaller.");
      return;
    }
    setImportText(await file.text());
    setImportName(file.name.replace(/\.[^.]+$/, ""));
  }

  async function applyImport() {
    setImportError(null);
    if (new TextEncoder().encode(importText).length > MAX_BYTES) {
      setImportError("CSV must be 5 MB or smaller.");
      return;
    }
    setImporting(true);
    try {
      const result = await api.importDataSheetCsv(importText);
      setColumns(result.columns);
      setRows(result.rows);
      if (!name.trim() && importName) setName(importName);
      setImportOpen(false);
      setImportText("");
      setImportName(null);
      setSaved(null);
    } catch (cause) {
      setImportError(errorMessage(cause));
    } finally {
      setImporting(false);
    }
  }

  return (
    <div className="data-sheet-editor">
      <div className="form-grid form-grid-2">
        <Field label="Name" htmlFor="data-sheet-name" required hint="Plans reference this name as their dataset.">
          <Input
            id="data-sheet-name"
            value={name}
            onChange={(event) => { setName(event.target.value); setSaved(null); }}
            placeholder="customers"
            className="mono"
            maxLength={120}
          />
        </Field>
        <Field label="Description" htmlFor="data-sheet-description">
          <Input
            id="data-sheet-description"
            value={description}
            onChange={(event) => { setDescription(event.target.value); setSaved(null); }}
            placeholder="What this data represents"
          />
        </Field>
      </div>

      <div className="data-sheet-toolbar">
        <span className="muted mono">{rows.length} rows · {columns.length} columns</span>
        <div className="data-sheet-toolbar-actions">
          <Button size="sm" variant="ghost" icon={<Icon name="upload" size={13} />} onClick={() => setImportOpen(true)}>
            Import CSV
          </Button>
          <Button size="sm" variant="ghost" icon={<Icon name="plus" size={12} />} onClick={addColumn}>
            Add column
          </Button>
          <Button size="sm" variant="ghost" icon={<Icon name="plus" size={12} />} onClick={addRow}>
            Add row
          </Button>
        </div>
      </div>

      <div className="sheet-grid-wrap">
        <table className="sheet-grid">
          <thead>
            <tr>
              <th className="sheet-row-index" scope="col">#</th>
              {columns.map((column, columnIndex) => (
                <th key={columnIndex} scope="col">
                  <div className="sheet-column-head">
                    <Input
                      value={column}
                      onChange={(event) => renameColumn(columnIndex, event.target.value)}
                      className="sheet-column-input mono"
                      aria-label={`Column ${columnIndex + 1} name`}
                      placeholder={`column_${columnIndex + 1}`}
                    />
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Remove column ${column || columnIndex + 1}`}
                      title="Remove column"
                      onClick={() => removeColumn(columnIndex)}
                      disabled={columns.length <= 1}
                    >
                      <Icon name="trash" size={12} />
                    </button>
                  </div>
                </th>
              ))}
              <th className="sheet-row-actions" scope="col">
                <span className="sr-only">Row actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                <td className="sheet-row-index mono">{rowIndex + 1}</td>
                {columns.map((column, columnIndex) => (
                  <td key={columnIndex}>
                    <Input
                      value={row[column] === null || row[column] === undefined ? "" : String(row[column])}
                      onChange={(event) => setCell(rowIndex, column, event.target.value)}
                      className="sheet-cell-input mono"
                      aria-label={`Row ${rowIndex + 1}, ${column || `column ${columnIndex + 1}`}`}
                      placeholder="null"
                    />
                  </td>
                ))}
                <td className="sheet-row-actions">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Remove row ${rowIndex + 1}`}
                    title="Remove row"
                    onClick={() => removeRow(rowIndex)}
                  >
                    <Icon name="trash" size={12} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows.length === 0 && (
          <div className="sheet-empty">
            <p className="muted">No rows yet. Add a row or import a CSV.</p>
            <Button size="sm" variant="ghost" icon={<Icon name="plus" size={12} />} onClick={addRow}>
              Add row
            </Button>
          </div>
        )}
      </div>

      {error !== null && <FormError>{errorMessage(error)}</FormError>}
      {saved && <InlineNotice tone="good">{saved}</InlineNotice>}

      <div className="data-sheet-footer">
        {!isNew && (
          <Button variant="danger" size="sm" icon={<Icon name="trash" size={13} />} onClick={() => setDeleteOpen(true)}>
            Delete sheet
          </Button>
        )}
        <span className="data-sheet-footer-spacer" />
        <Button variant="primary" onClick={save} loading={saving} icon={<Icon name="check" size={13} />}>
          {isNew ? "Create sheet" : "Save sheet"}
        </Button>
      </div>

      <Modal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        title="Import CSV"
        width={620}
        footer={
          <>
            <Button variant="ghost" onClick={() => setImportOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={applyImport} loading={importing} disabled={!importText.trim()}>
              Use this CSV
            </Button>
          </>
        }
      >
        <div className="import-dialog">
          <Field label="CSV file" hint="RFC4180 quoting is supported. Max 5 MB.">
            <input
              type="file"
              className="file-input"
              accept=".csv,text/csv,text/plain"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void readImportFile(file);
              }}
            />
          </Field>
          <Field label="Or paste CSV" htmlFor="data-sheet-csv">
            <Textarea
              id="data-sheet-csv"
              value={importText}
              onChange={(event) => { setImportText(event.target.value); setImportName(null); }}
              rows={9}
              className="mono"
              placeholder={'email,name\n"jane@example.com","Doe, Jane"'}
              spellCheck={false}
            />
          </Field>
          {importError && <p className="field-error" role="alert">{importError}</p>}
          <p className="field-hint">The first row becomes the column names. Imported rows replace the current grid.</p>
        </div>
      </Modal>

      <Modal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        title="Delete data sheet"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)}>Cancel</Button>
            <Button variant="danger" onClick={remove} loading={deleting}>Delete</Button>
          </>
        }
      >
        <p>Delete <strong>{sheet?.name}</strong>? Plans that reference it as a dataset will fail validation until they point elsewhere.</p>
      </Modal>
    </div>
  );
}
