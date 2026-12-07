import { useMemo } from "react";
import type { DBTablePreview, DBTableSummary } from "../../../api/types";
import { DataTable } from "../../../ui/data";
import { TagPill } from "../../../ui/readouts";
import { useI18n } from "../../../i18n";

interface PreviewRow {
  key: string;
  values: string[];
}

export function DatabaseRowsGrid({ preview }: { preview: DBTablePreview }) {
  const { t } = useI18n();
  const rows = useMemo<PreviewRow[]>(
    () => preview.rows.map((values, index) => ({ key: `row-${index}`, values })),
    [preview.rows],
  );
  return (
    <div className="pj-db-grid-scroll">
      <DataTable<PreviewRow>
        ariaLabel={t("projects.v2.dbRowsPreviewAria")}
        rows={rows}
        getRowId={(row) => row.key}
        compact
        columns={preview.columns.map((column, columnIndex) => ({
          key: `${columnIndex}:${column}`,
          header: column,
          width: "minmax(var(--table-num-w), 1fr)",
          mono: true,
          render: (row) => row.values[columnIndex] ?? "",
        }))}
      />
    </div>
  );
}

export function DatabaseSchemaGrid({ table }: { table: DBTableSummary }) {
  const { t } = useI18n();
  type ColumnRow = DBTableSummary["columns"][number];
  return (
    <div className="pj-db-grid-scroll">
      <DataTable<ColumnRow>
        ariaLabel={t("projects.v2.dbSchemaGridAria", { name: table.name })}
        rows={table.columns}
        getRowId={(column) => column.name}
        compact
        columns={[
          { key: "name", header: t("common.db.colName"), width: "minmax(0, 1.1fr)", render: (column) => <strong>{column.name}</strong> },
          { key: "type", header: t("common.db.colType"), width: "minmax(0, 1fr)", mono: true, render: (column) => <code>{column.type || t("projects.common.unknown")}</code> },
          {
            key: "constraint",
            header: t("common.db.colConstraints"),
            width: "var(--col-status)",
            render: (column) => column.primary_key ? (
              <TagPill tone="warn" label={t("common.db.pk")} />
            ) : (
              <TagPill tone={column.nullable ? "muted" : "neutral"} label={column.nullable ? t("common.db.nullable") : t("common.db.notNull")} />
            ),
          },
          { key: "default", header: t("common.db.colDefault"), width: "minmax(0, 1fr)", mono: true, render: (column) => <code>{column.default_val || "—"}</code> },
        ]}
      />
    </div>
  );
}
