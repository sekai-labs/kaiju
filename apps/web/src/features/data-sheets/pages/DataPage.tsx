import { useEffect, useState } from "react";
import { api } from "../../../shared/api/client";
import type { DataSheetDto } from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import { Button, EmptyState, Input, LoadingBlock, Panel } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { DataSheetEditor } from "../components/DataSheetEditor";
import { Pagination, useDebouncedValue, usePagination } from "../../../shared/components/Pagination";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";
import { classNames, formatRelative, shortId } from "../../../shared/lib/format";

export function DataPage() {
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebouncedValue(query);
  const pager = usePagination(debouncedQuery);
  const sheets = useResource(
    (signal) =>
      api.listDataSheetsPage(
        { q: debouncedQuery.trim() || undefined, limit: pager.limit, offset: pager.offset },
        signal,
      ),
    [debouncedQuery, pager.limit, pager.offset],
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const items = sheets.data?.items ?? [];
  const total = sheets.data?.total ?? items.length;
  const detail = useResource(
    async (signal) => {
      if (creating || !selectedId) return null;
      return api.getDataSheet(selectedId, signal);
    },
    [creating, selectedId],
  );

  useEffect(() => {
    if (creating) return;
    if (items.length === 0) {
      if (selectedId) setSelectedId(null);
      return;
    }
    if (!selectedId || !items.some((sheet) => sheet.id === selectedId)) setSelectedId(items[0]!.id);
  }, [creating, selectedId, items]);

  const selected = creating ? null : detail.data;

  function handleSaved(sheet: DataSheetDto) {
    setCreating(false);
    setSelectedId(sheet.id);
    detail.setData(sheet);
    sheets.reload();
  }

  function handleDeleted() {
    setSelectedId(null);
    setCreating(false);
    sheets.reload();
  }

  return (
    <div className="page">
      <PageHeader
        title="Data"
        eyebrow="Testcase data"
        description="Project-level spreadsheets that plans reuse as datasets. Columns become {{column}} variables in requests."
        actions={
          <Button
            variant="primary"
            icon={<Icon name="plus" size={14} />}
            onClick={() => { setCreating(true); setSelectedId(null); }}
          >
            New sheet
          </Button>
        }
      />

      {sheets.error !== null && <ErrorState error={sheets.error} onRetry={sheets.reload} />}

      <div className="master-detail">
        <Panel title="Data sheets" bodyClassName="list-panel-body">
          <div className="mb-2">
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search data sheets…"
              aria-label="Search data sheets"
            />
          </div>
          {sheets.loading && items.length === 0 ? (
            <LoadingBlock rows={5} compact />
          ) : items.length === 0 ? (
            <EmptyState
              title="No data sheets"
              description="Create a sheet or import a CSV to reuse testcase data across plans."
              action={<Button onClick={() => setCreating(true)} icon={<Icon name="plus" size={14} />}>New sheet</Button>}
            />
          ) : (
            <ul className="entity-list">
              {items.map((sheet) => (
                <li key={sheet.id}>
                  <button
                    type="button"
                    className={classNames("entity-item", !creating && selectedId === sheet.id && "entity-item-active")}
                    onClick={() => { setCreating(false); setSelectedId(sheet.id); }}
                    aria-current={!creating && selectedId === sheet.id ? "true" : undefined}
                  >
                    <span className="entity-name">{sheet.name}</span>
                    <span className="entity-url mono">
                      {sheet.columns.slice(0, 4).join(", ")}
                      {sheet.columns.length > 4 ? ` +${sheet.columns.length - 4}` : ""}
                    </span>
                    <span className="entity-meta">
                      <span>{sheet.rowCount} rows</span>
                      <span>{sheet.columns.length} columns</span>
                      <span>{formatRelative(sheet.updatedAt)}</span>
                    </span>
                  </button>
                </li>
              ))}
              {creating && (
                <li>
                  <div className="entity-item entity-item-new">
                    <span className="entity-name">New data sheet</span>
                    <span className="entity-url muted">not saved</span>
                  </div>
                </li>
              )}
            </ul>
          )}
          <Pagination
            total={total}
            limit={pager.limit}
            offset={pager.offset}
            onOffsetChange={pager.setOffset}
            onLimitChange={pager.setLimit}
            loading={sheets.loading}
            itemLabel="sheets"
          />
        </Panel>

        <Panel
          title={creating ? "New data sheet" : selected ? `Edit ${selected.name}` : "Data sheet"}
          subtitle={selected ? <span className="mono">{shortId(selected.id)} · updated {formatRelative(selected.updatedAt)}</span> : undefined}
          bodyClassName="detail-panel-body"
        >
          {detail.error !== null && !creating ? (
            <ErrorState error={detail.error} onRetry={detail.reload} />
          ) : creating || selected ? (
            <DataSheetEditor
              key={creating ? "new-sheet" : selected?.id}
              sheet={selected}
              onSaved={handleSaved}
              onDeleted={handleDeleted}
            />
          ) : selectedId && detail.loading ? (
            <LoadingBlock rows={6} />
          ) : (
            <EmptyState
              title="Select a data sheet"
              description="Choose a sheet from the list or create a new one."
              action={<Button onClick={() => setCreating(true)}>New sheet</Button>}
            />
          )}
        </Panel>
      </div>
    </div>
  );
}
