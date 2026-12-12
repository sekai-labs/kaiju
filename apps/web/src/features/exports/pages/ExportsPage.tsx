import { useState } from "react";
import { api, errorMessage, saveBlob } from "../../../shared/api/client";
import type { ExportJob } from "../../../shared/api/types";
import { useResource } from "../../../shared/hooks/useResource";
import { Badge, Button, EmptyState, ErrorNotice, Input, LoadingBlock, Panel } from "../../../shared/components/ui";
import { Icon } from "../../../shared/components/Icon";
import { Pagination, useDebouncedValue, usePagination } from "../../../shared/components/Pagination";
import { formatDateTime } from "../../../shared/lib/format";
import { PageHeader } from "../../../shared/components/PageHeader";
import { ErrorState } from "../../../shared/components/ErrorState";

function scopeLabel(job: ExportJob): string {
  const scope = job.scope;
  if (scope.type === "run") return `run ${scope.runIds?.[0]?.slice(0, 8) ?? "?"}`;
  if (scope.type === "runs") return `${scope.runIds?.length ?? 0} runs`;
  if (scope.type === "campaign") return `campaign ${scope.campaignId?.slice(0, 8) ?? "?"}`;
  return "filtered runs";
}

function statusTone(status: ExportJob["status"]): "neutral" | "warn" | "info" | "good" | "bad" {
  if (status === "done") return "good";
  if (status === "failed") return "bad";
  if (status === "running") return "info";
  return "warn";
}

export function ExportsPage() {
  const [searchInput, setSearchInput] = useState("");
  const q = useDebouncedValue(searchInput.trim());
  const pagination = usePagination([q]);
  const exports = useResource(
    (signal) =>
      api.listExportsPage(
        { q: q || undefined, limit: pagination.limit, offset: pagination.offset },
        signal,
      ),
    [q, pagination.limit, pagination.offset],
  );
  const [downloading, setDownloading] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const items = exports.data?.items ?? [];
  const total = exports.data?.total ?? 0;
  const searching = q.length > 0;

  async function download(job: ExportJob) {
    setDownloading(job.id);
    setError(null);
    try {
      saveBlob(await api.downloadExport(job.id));
    } catch (cause) {
      setError(cause);
    } finally {
      setDownloading(null);
    }
  }

  return (
    <div className="page">
      <PageHeader
        title="Exports"
        eyebrow="Report jobs"
        description="Generated workbooks, CSV and JSON exports. Files are private and downloaded with the API token."
        actions={
          <Button variant="ghost" icon={<Icon name="refresh" size={14} />} onClick={exports.reload} loading={exports.loading}>
            Refresh
          </Button>
        }
      />

      <div className="filter-bar" role="search" aria-label="Export filters">
        <label className="search-field">
          <Icon name="search" size={14} />
          <span className="sr-only">Search exports</span>
          <Input
            type="search"
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder="Search exports…"
            aria-label="Search exports"
          />
        </label>
        <div className="filter-spacer" />
        {exports.data && (
          <span className="result-count">
            {total} export{total === 1 ? "" : "s"}
            {searching ? " matching" : ""}
          </span>
        )}
      </div>

      {error !== null && <ErrorNotice title="Download failed" error={new Error(errorMessage(error))} />}
      {exports.error !== null && <ErrorState error={exports.error} onRetry={exports.reload} />}

      <Panel className="table-panel" bodyClassName="table-panel-body">
        {exports.loading && !exports.data ? (
          <LoadingBlock rows={6} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Icon name="download" size={26} />}
            title={searching ? "No exports match this search" : "No exports yet"}
            description={
              searching
                ? "Try a different filename or status, or clear the search to see the full list."
                : "Create an export from a run, selected runs, or a campaign. Jobs appear here with their generated file."
            }
            action={
              searching ? (
                <button type="button" className="btn btn-default btn-md" onClick={() => setSearchInput("")}>
                  Clear search
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table exports-table">
              <caption className="sr-only">Export jobs</caption>
              <thead>
                <tr>
                  <th scope="col">Created</th>
                  <th scope="col">Scope</th>
                  <th scope="col">Format</th>
                  <th scope="col">Status</th>
                  <th scope="col">File</th>
                  <th scope="col">Finished</th>
                  <th scope="col" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {items.map((job) => (
                  <tr key={job.id}>
                    <td className="mono">{formatDateTime(job.createdAt)}</td>
                    <td>
                      <span className="cell-strong">{scopeLabel(job)}</span>
                      <span className="cell-sub mono">{job.scope.type}{job.scope.includeRaw ? " · raw" : ""}</span>
                    </td>
                    <td><span className="badge badge-neutral mono">{job.format}</span></td>
                    <td>
                      <Badge tone={statusTone(job.status)}>{job.status}</Badge>
                      {job.status === "failed" && job.error && <span className="cell-sub text-bad">{job.error}</span>}
                    </td>
                    <td className="mono">{job.filename ?? "—"}</td>
                    <td className="mono">{formatDateTime(job.finishedAt)}</td>
                    <td className="cell-action">
                      {job.status === "done" ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={downloading === job.id}
                          onClick={() => download(job)}
                          icon={<Icon name="download" size={13} />}
                        >
                          Download
                        </Button>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {total > 0 && (
          <Pagination
            total={total}
            limit={pagination.limit}
            offset={pagination.offset}
            onOffsetChange={pagination.setOffset}
            onLimitChange={pagination.setLimit}
            loading={exports.loading}
            itemLabel="exports"
          />
        )}
      </Panel>
    </div>
  );
}
