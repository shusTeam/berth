import { useCallback, useEffect, useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type { DBOverview, DBTablePreview, DBTableSummary } from "../api/types";
import { useBerthStore } from "../state/BerthStore";
import { FoldCard, SearchField } from "./controls";
import { VirtualList } from "./VirtualList";
import {
  ActionButton,
  EmptyState,
  FeedbackBanner,
  IconButton,
  SegmentedPicker,
  SkeletonPanel,
  StatusBadge,
  TagPill,
} from "./primitives";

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
  const store = useBerthStore();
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
    () => (store.openersOverview?.openers ?? []).filter((o) => o.kind === "database" && o.ready),
    [store.openersOverview?.openers],
  );
  const defaultDbOpenerId =
    store.openersOverview?.preference.project_overrides?.[projectId]?.database ??
    store.openersOverview?.preference.defaults?.database ??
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
        <div className="toolbar-row">
          {detached ? (
            <>
              <strong>{tbl.name}</strong>
              {tbl.schema ? <span className="slot-role-pill">{tbl.schema}</span> : null}
              <span className="collection-note tabular-nums">
                {tbl.approx_rows >= 0 ? `≈ ${tbl.approx_rows} 行` : "—"} · {tbl.columns.length} 列
              </span>
            </>
          ) : null}
          <SegmentedPicker
            size="sm"
            ariaLabel={`切换 ${tbl.name} 详情视图`}
            value={detailMode}
            onChange={(nextMode) => {
              setDetailMode(nextMode);
              if (nextMode === "rows" && !preview && !isPreviewLoading) {
                void loadTablePreview(tbl);
              }
            }}
            options={[
              { value: "rows", label: "前 50 行数据" },
              { value: "schema", label: "列结构" },
            ]}
          />
          <span className="toolbar-spacer" />
          {detailMode === "rows" ? (
            <IconButton
              icon="refresh"
              label={`刷新 ${tbl.name} 数据预览`}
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
                <EmptyState summary="该表暂无数据行" />
              ) : (
                <>
                  <div
                    className="db-preview-scroll"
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
                    <table className="data-table">
                      <thead>
                        <tr>
                          {preview.columns.map((col) => (
                            <th key={col}>{col}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {preview.rows.map((row, rIdx) => (
                          <tr key={rIdx}>
                            {preview.columns.map((_, cIdx) => (
                              <td key={cIdx} className="tabular-nums">
                                {row[cIdx] ?? ""}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {preview.truncated ? (
                    <div className="toolbar-row">
                      <span className="collection-note tabular-nums">
                        已加载 {preview.rows.length} 行（向下滚动自动加载更多）
                      </span>
                      <span className="toolbar-spacer" />
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        busy={isPreviewLoading}
                        onClick={() => void loadTablePreview(tbl, true)}
                      >
                        加载下 50 行
                      </ActionButton>
                    </div>
                  ) : null}
                </>
              )
            ) : null}
          </>
        ) : (
          <div className="db-preview-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>列名</th>
                  <th>类型</th>
                  <th className="col-center">约束</th>
                  <th>默认值</th>
                </tr>
              </thead>
              <tbody>
                {tbl.columns.map((col) => (
                  <tr key={col.name}>
                    <td>
                      <strong>{col.name}</strong>
                    </td>
                    <td>
                      <code>{col.type || "—"}</code>
                    </td>
                    <td className="col-center">
                      {col.primary_key ? (
                        <TagPill tone="indigo" label="主键" />
                      ) : (
                        <TagPill tone={col.nullable ? "muted" : "neutral"} label={col.nullable ? "可空" : "非空"} />
                      )}
                    </td>
                    <td>
                      <code>{col.default_val || "—"}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </>
    );
  };

  const activeTable = filteredTables.find((t) => tableKey(t.schema, t.name) === openKey) ?? null;

  return (
    <div className={detached ? "git-workbench-root" : "workspace-stack"} data-detached={detached ? "true" : undefined}>
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />

      {overview?.error ? (
        <FeedbackBanner error={{ kind: "business", message: overview.error }} />
      ) : null}

      {overview && !overview.configured ? (
        <EmptyState
          icon="database"
          summary="未在 .env / .env.local 中发现 DATABASE_URL、DB_* 或 SQLITE_* 数据库配置"
          actionLabel="刷新"
          onAction={() => void loadOverview()}
        />
      ) : null}

      {overview?.configured ? (
        <>
          <div className="toolbar-row">
            <StatusBadge tone="info" label={formatDriverLabel(overview.driver)} />
            {overview.target_summary ? <code className="inline-code-pill">{overview.target_summary}</code> : null}
            {overview.source_file ? <span className="collection-note">来源：{overview.source_file}</span> : null}
            {!detached ? (
              <SearchField label="过滤数据表" value={query} onChange={setQuery} placeholder="过滤表名…" />
            ) : null}
            <span className="toolbar-spacer" />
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
                独立窗口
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
                外部客户端
              </ActionButton>
            ) : null}
            <IconButton icon="refresh" label="刷新数据库结构" busy={loading} onClick={() => void loadOverview()} />
          </div>

          {filteredTables.length === 0 ? (
            <EmptyState
              summary={overview.tables.length === 0 ? "已连接数据库，当前库内暂无数据表" : "没有匹配的数据表"}
              actionLabel={query ? "清空过滤" : undefined}
              onAction={query ? () => setQuery("") : undefined}
            />
          ) : detached ? (
            <div className="db-workbench-split">
              <aside className="db-workbench-sidebar" aria-label="数据表目录">
                <SearchField label="过滤数据表" value={query} onChange={setQuery} placeholder="过滤表名…" />
                <VirtualList
                  className="db-workbench-list"
                  items={filteredTables}
                  itemHeight={31}
                  getKey={(tbl) => tableKey(tbl.schema, tbl.name)}
                  renderItem={(tbl) => {
                    const key = tableKey(tbl.schema, tbl.name);
                    const active = openKey === key;
                    return (
                      <button
                        type="button"
                        className="git-workbench-nav-item ctrl-focus"
                        data-active={active ? "true" : "false"}
                        onClick={() => {
                          setOpenKey(key);
                          if (!previews[key] && previewLoadingKey !== key) {
                            void loadTablePreview(tbl);
                          }
                        }}
                      >
                        <span>{tbl.name}</span>
                        <span className="collection-note tabular-nums">
                          {tbl.approx_rows >= 0 ? tbl.approx_rows : `${tbl.columns.length}列`}
                        </span>
                      </button>
                    );
                  }}
                />
              </aside>
              <section className="db-workbench-main">
                {activeTable ? (
                  renderTableDetail(activeTable)
                ) : (
                  <EmptyState summary="选择左侧数据表查看只读样本与列结构" />
                )}
              </section>
            </div>
          ) : (
            <div className="fold-card-list">
              {filteredTables.map((tbl) => {
                const key = tableKey(tbl.schema, tbl.name);
                const isOpen = openKey === key;
                const preview = previews[key];
                const isPreviewLoading = previewLoadingKey === key;

                return (
                  <FoldCard
                    key={key}
                    open={isOpen}
                    icon="database"
                    title={tbl.name}
                    badges={tbl.schema ? <span className="slot-role-pill">{tbl.schema}</span> : null}
                    summaryRight={
                      <span className="collection-note tabular-nums">
                        {tbl.approx_rows >= 0 ? `≈ ${tbl.approx_rows} 行` : "—"} · {tbl.columns.length} 列
                      </span>
                    }
                    onOpenChange={(nextOpen) => {
                      setOpenKey(nextOpen ? key : null);
                      if (nextOpen && !preview && !isPreviewLoading) {
                        void loadTablePreview(tbl);
                      }
                    }}
                  >
                    <div className="workspace-stack">{renderTableDetail(tbl)}</div>
                  </FoldCard>
                );
              })}
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
