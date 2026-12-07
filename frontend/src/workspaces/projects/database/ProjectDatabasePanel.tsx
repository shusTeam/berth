import { useCallback, useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { DBOverview, DBTablePreview, DBTableSummary } from "../../../api/types";

import { useSettingsStore } from "../../../state/settings";
import { SearchField } from "../../../ui/form";
import { DataTable, VirtualList } from "../../../ui/data";
import { ActionButton, IconButton, Pressable } from "../../../ui/buttons";
import { SegmentedPicker } from "../../../ui/form";
import { StatusBadge } from "../../../ui/readouts";
import { EmptyState, FeedbackBanner, SkeletonPanel } from "../../../ui/overlays";
import { DatabaseRowsGrid, DatabaseSchemaGrid } from "./DatabaseGrids";
import { useI18n } from "../../../i18n";

function formatDriverLabel(driver: string): string {
  const d = driver.trim().toLowerCase();
  if (d === "sqlite" || d === "sqlite3") return "SQLite";
  if (d === "postgres" || d === "postgresql" || d === "pg") return "PostgreSQL";
  if (d === "mysql" || d === "mariadb") return "MySQL";
  return driver || "Database";
}

function tableKey(schema: string, name: string): string {
  return `${schema || "default"}.${name}`;
}

/** 项目只读数据库速览与前 50 行预览面板（`dbview` 插件）。独立窗口下自动切换为主从分栏满高视图。 */
export function ProjectDatabasePanel({
  projectId,
  projectDir,
  projectName,
  detached = false,
  hidePopout = false,
}: {
  projectId: string;
  projectDir: string;
  projectName?: string;
  detached?: boolean;
  hidePopout?: boolean;
}) {
  const settingsStore = useSettingsStore();
  const { t: tr } = useI18n();
  const [overview, setOverview] = useState<DBOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<StructuredUIError | null>(null);
  const [query, setQuery] = useState("");
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [detailMode, setDetailMode] = useState<"rows" | "schema">("rows");
  const [previews, setPreviews] = useState<Record<string, DBTablePreview>>({});
  const [previewLoadingKey, setPreviewLoadingKey] = useState<string | null>(null);
  const [previewErrors, setPreviewErrors] = useState<Record<string, StructuredUIError | null>>({});

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await berthApi.inspectProjectDatabase(projectDir);
      setOverview(next);
    } catch (cause) {
      setError(classifyError(cause as Error));
    } finally {
      setLoading(false);
    }
  }, [projectDir]);

  useEffect(() => {
    setOpenKey(null);
    setPreviews({});
    setPreviewErrors({});
    void loadOverview();
  }, [loadOverview]);

  const loadTablePreview = useCallback(
    async (tbl: DBTableSummary, append = false) => {
      const key = tableKey(tbl.schema, tbl.name);
      const existing = previews[key];
      const offset = append && existing ? existing.rows.length : 0;
      setPreviewLoadingKey(key);
      setPreviewErrors((cur) => ({ ...cur, [key]: null }));
      try {
        const res = await berthApi.previewProjectDatabaseTable(projectDir, tbl.schema, tbl.name, 50, offset);
        setPreviews((cur) => {
          const prev = cur[key];
          if (append && prev) {
            return {
              ...cur,
              [key]: {
                ...res,
                columns: prev.columns.length > 0 ? prev.columns : res.columns,
                rows: [...prev.rows, ...res.rows],
              },
            };
          }
          return { ...cur, [key]: res };
        });
      } catch (cause) {
        setPreviewErrors((cur) => ({ ...cur, [key]: classifyError(cause as Error) }));
      } finally {
        setPreviewLoadingKey((cur) => (cur === key ? null : cur));
      }
    },
    [projectDir, previews],
  );

  const dbOpeners = useMemo(
    () => (settingsStore.openersOverview?.openers ?? []).filter((o) => o.kind === "database" && o.ready),
    [settingsStore.openersOverview?.openers],
  );
  const defaultDbOpenerId =
    settingsStore.openersOverview?.preference.project_overrides?.[projectId]?.database ??
    settingsStore.openersOverview?.preference.defaults?.database ??
    dbOpeners[0]?.id ??
    "";

  const filteredTables = useMemo(() => {
    const tables = overview?.tables ?? [];
    const q = query.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter((t) => `${t.schema} ${t.name}`.toLowerCase().includes(q));
  }, [overview?.tables, query]);

  // 独立窗口下默认选中第一张表，直接展示数据网格
  useEffect(() => {
    if (!detached || filteredTables.length === 0) return;
    const stillExists = openKey && filteredTables.some((t) => tableKey(t.schema, t.name) === openKey);
    if (!stillExists) {
      const first = filteredTables[0];
      const firstKey = tableKey(first.schema, first.name);
      setOpenKey(firstKey);
      if (!previews[firstKey] && previewLoadingKey !== firstKey) {
        void loadTablePreview(first);
      }
    }
  }, [detached, filteredTables, openKey, previews, previewLoadingKey, loadTablePreview]);

  if (loading && !overview) {
    return <SkeletonPanel variant="db-workbench" rows={3} detached={detached} />;
  }

  const renderTableDetail = (tbl: DBTableSummary) => {
    const key = tableKey(tbl.schema, tbl.name);
    const preview = previews[key];
    const previewErr = previewErrors[key] ?? null;
    const isPreviewLoading = previewLoadingKey === key;

    return (
      <>
        <div className="pj-row">
          {detached ? (
            <>
              <strong>{tbl.name}</strong>
              {tbl.schema ? <span className="pj-pill">{tbl.schema}</span> : null}
              <span className="pj-note tabular-nums">
                {tbl.approx_rows >= 0 ? tr("common.db.approxRowsCols", { rows: tbl.approx_rows, cols: tbl.columns.length }) : tr("common.db.unknownRowsCols", { cols: tbl.columns.length })}
              </span>
            </>
          ) : null}
          <SegmentedPicker
            size="sm"
            ariaLabel={tr("common.db.detailModeAria", { name: tbl.name })}
            value={detailMode}
            onChange={(nextMode) => {
              setDetailMode(nextMode);
              if (nextMode === "rows" && !preview && !isPreviewLoading) {
                void loadTablePreview(tbl);
              }
            }}
            options={[
              { value: "rows", label: tr("common.db.modeRows") },
              { value: "schema", label: tr("common.db.modeSchema") },
            ]}
          />
          <span className="pj-spacer" />
          {detailMode === "rows" ? (
            <IconButton
              icon="refresh"
              label={tr("common.db.refreshPreview", { name: tbl.name })}
              busy={isPreviewLoading}
              onClick={() => void loadTablePreview(tbl)}
            />
          ) : null}
        </div>

        {detailMode === "rows" ? (
          <>
            <FeedbackBanner
              error={previewErr}
              onDismiss={() => setPreviewErrors((cur) => ({ ...cur, [key]: null }))}
            />
            {isPreviewLoading && !preview ? <SkeletonPanel variant="db-grid" rows={detached ? 6 : 4} /> : null}
            {preview ? (
              preview.rows.length === 0 ? (
                <EmptyState summary={tr("common.db.noRows")} />
              ) : (
                <>
                  <div
                    className="pj-db-preview-scroll"
                    onScroll={(e) => {
                      const el = e.currentTarget;
                      if (
                        preview.truncated &&
                        !isPreviewLoading &&
                        el.scrollHeight - el.scrollTop - el.clientHeight < 120
                      ) {
                        void loadTablePreview(tbl, true);
                      }
                    }}
                  >
                    <DatabaseRowsGrid preview={preview} />
                  </div>
                  {preview.truncated ? (
                    <div className="pj-row">
                      <span className="pj-note tabular-nums">
                        {tr("common.db.loadedMoreHint", { count: preview.rows.length })}
                      </span>
                      <span className="pj-spacer" />
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        busy={isPreviewLoading}
                        onClick={() => void loadTablePreview(tbl, true)}
                      >
                        {tr("common.db.loadNext50")}
                      </ActionButton>
                    </div>
                  ) : null}
                </>
              )
            ) : null}
          </>
        ) : (
          <div className="pj-db-preview-scroll">
            <DatabaseSchemaGrid table={tbl} />
          </div>
        )}
      </>
    );
  };

  const activeTable = filteredTables.find((t) => tableKey(t.schema, t.name) === openKey) ?? null;

  return (
    <div className={detached ? "pj-db-root" : "pj-stack"} data-detached={detached ? "true" : undefined}>
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />

      {overview?.error ? (
        <FeedbackBanner error={{ kind: "business", message: overview.error }} />
      ) : null}

      {overview && !overview.configured ? (
        <EmptyState
          icon="database"
          summary={tr("common.db.notConfigured")}
          actionLabel={tr("projects.common.refresh")}
          onAction={() => void loadOverview()}
        />
      ) : null}

      {overview?.configured ? (
        <>
          <div className="pj-row">
            <StatusBadge tone="info" label={formatDriverLabel(overview.driver)} />
            {overview.target_summary ? <code className="pj-code-pill">{overview.target_summary}</code> : null}
            {overview.source_file ? <span className="pj-note">{tr("common.db.sourceLabel", { file: overview.source_file })}</span> : null}
            {!detached ? (
              <SearchField label={tr("common.db.filterAria")} value={query} onChange={setQuery} placeholder={tr("common.db.filterPlaceholder")} />
            ) : null}
            <span className="pj-spacer" />
            {!detached && !hidePopout ? (
              <ActionButton
                size="sm"
                variant="secondary"
                icon="external"
                onClick={() =>
                  void berthApi
                    .openProjectDBWindow(projectId, projectDir, projectName || projectId)
                    .catch((cause) => setError(classifyError(cause as Error)))
                }
              >
                {tr("projects.git.detachedBtn")}
              </ActionButton>
            ) : null}
            {dbOpeners.length > 0 ? (
              <ActionButton
                size="sm"
                variant="ghost"
                icon="external"
                onClick={() =>
                  void berthApi
                    .launchOpener(defaultDbOpenerId, projectId, projectDir)
                    .catch((cause) => setError(classifyError(cause as Error)))
                }
              >
                {tr("common.db.externalClient")}
              </ActionButton>
            ) : null}
            <IconButton icon="refresh" label={tr("common.db.refreshSchema")} busy={loading} onClick={() => void loadOverview()} />
          </div>

          {filteredTables.length === 0 ? (
            <EmptyState
              summary={overview.tables.length === 0 ? tr("common.db.emptyDatabase") : tr("common.db.noMatchingTables")}
              actionLabel={query ? tr("common.db.clearFilter") : undefined}
              onAction={query ? () => setQuery("") : undefined}
            />
          ) : detached ? (
            <div className="pj-db-split">
              <aside className="pj-db-sidebar" aria-label={tr("common.db.tableListAria")}>
                <SearchField label={tr("common.db.filterAria")} value={query} onChange={setQuery} placeholder={tr("common.db.filterPlaceholder")} />
                <VirtualList
                  className="pj-db-list"
                  items={filteredTables}
                  itemHeight={31}
                  getKey={(tbl) => tableKey(tbl.schema, tbl.name)}
                  renderItem={(tbl) => {
                    const key = tableKey(tbl.schema, tbl.name);
                    const active = openKey === key;
                    return (
                      <Pressable
                        className="pj-db-nav-item"
                        data-active={active ? "true" : "false"}
                        onClick={() => {
                          setOpenKey(key);
                          if (!previews[key] && previewLoadingKey !== key) {
                            void loadTablePreview(tbl);
                          }
                        }}
                      >
                        <span>{tbl.name}</span>
                        <span className="pj-note tabular-nums">
                          {tbl.approx_rows >= 0 ? tbl.approx_rows : tr("common.db.colsShort", { cols: tbl.columns.length })}
                        </span>
                      </Pressable>
                    );
                  }}
                />
              </aside>
              <section className="pj-db-main">
                {activeTable ? (
                  renderTableDetail(activeTable)
                ) : (
                  <EmptyState summary={tr("common.db.selectTablePrompt")} />
                )}
              </section>
            </div>
          ) : (
            <div className="pj-stack">
              <DataTable<DBTableSummary>
                ariaLabel={tr("projects.v2.dbTablesAria")}
                rows={filteredTables}
                getRowId={(tbl) => tableKey(tbl.schema, tbl.name)}
                selectedIds={openKey ? [openKey] : []}
                selectionMode="single"
                onSelectionChange={(ids) => {
                  const nextKey = ids[0] ?? null;
                  setOpenKey(nextKey);
                  const nextTable = filteredTables.find((tbl) => tableKey(tbl.schema, tbl.name) === nextKey);
                  if (nextTable && nextKey && !previews[nextKey] && previewLoadingKey !== nextKey) void loadTablePreview(nextTable);
                }}
                onActivate={(tbl) => {
                  const key = tableKey(tbl.schema, tbl.name);
                  setOpenKey(key);
                  if (!previews[key] && previewLoadingKey !== key) void loadTablePreview(tbl);
                }}
                compact
                columns={[
                  {
                    key: "name",
                    header: tr("projects.v2.dbColTable"),
                    width: "minmax(0, 1.3fr)",
                    render: (tbl) => (
                      <span className="pj-cell-main">
                        <strong>{tbl.name}</strong>
                        {tbl.schema ? <span className="pj-note">{tbl.schema}</span> : null}
                      </span>
                    ),
                  },
                  {
                    key: "rows",
                    header: tr("projects.v2.dbColRows"),
                    width: "var(--table-num-w)",
                    align: "right",
                    mono: true,
                    sortValue: (tbl) => tbl.approx_rows,
                    render: (tbl) => (tbl.approx_rows >= 0 ? `≈ ${tbl.approx_rows}` : "—"),
                  },
                  {
                    key: "columns",
                    header: tr("projects.v2.dbColColumns"),
                    width: "var(--table-num-w)",
                    align: "right",
                    mono: true,
                    sortValue: (tbl) => tbl.columns.length,
                    render: (tbl) => String(tbl.columns.length),
                  },
                ]}
              />
              {activeTable ? <div className="pj-db-embedded-detail">{renderTableDetail(activeTable)}</div> : null}
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
