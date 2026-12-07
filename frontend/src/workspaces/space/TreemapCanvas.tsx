import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { formatBytes } from "../../api/viewModels";
import { useI18n } from "../../i18n";
import { MorphIcon, Pressable } from "../../ui/buttons";
import { SegmentedPicker } from "../../ui/form";
import { EmptyState, useTooltip } from "../../ui/overlays";
import {
  computeSquarifiedLayout,
  type LayoutTile,
  type TreemapItem,
  type TreemapSizeMode,
  type TreemapTileKind,
} from "./treemapLayout";

const KIND_ORDER: readonly TreemapTileKind[] = ["neutral", "cache", "lock", "git", "cloud"];

function kindLabelKey(kind: TreemapTileKind) {
  switch (kind) {
    case "cache":
      return "storage.v2.treemap.kindCache" as const;
    case "lock":
      return "storage.v2.treemap.kindLock" as const;
    case "git":
      return "storage.v2.treemap.kindGit" as const;
    case "cloud":
      return "storage.v2.treemap.kindCloud" as const;
    default:
      return "storage.v2.treemap.kindNeutral" as const;
  }
}

function resolveTrail(items: readonly TreemapItem[], trail: readonly string[]): TreemapItem[] {
  const resolved: TreemapItem[] = [];
  let level = items;
  for (const id of trail) {
    const hit = level.find((entry) => entry.id === id && entry.children && entry.children.length > 0);
    if (!hit || !hit.children) break;
    resolved.push(hit);
    level = hit.children;
  }
  return resolved;
}

function TreemapTileButton({
  tile,
  selected,
  mode,
  onActivate,
}: {
  tile: LayoutTile;
  selected: boolean;
  mode: TreemapSizeMode;
  onActivate: (item: TreemapItem) => void;
}) {
  const { t } = useI18n();
  const { item } = tile;
  const hasChildren = Boolean(item.children && item.children.length > 0);
  const exclusiveText =
    item.exclusiveBytes == null ? t("common.unknown") : formatBytes(item.exclusiveBytes);
  const details = [
    item.sublabel !== item.label ? item.sublabel : "",
    `${t("common.chart.treemapLogicalSize")}${formatBytes(item.logicalBytes)}`,
    `${t("storage.v2.treemap.exclusiveLabel")}${exclusiveText}`,
    item.locked && item.lockReason ? t("common.chart.treemapLocked", { reason: item.lockReason }) : "",
    hasChildren
      ? t("storage.v2.treemap.clickDrill")
      : selected
        ? t("common.chart.treemapSelected")
        : t("common.chart.treemapClickLocate"),
  ].filter(Boolean);

  const tip = useTooltip<HTMLButtonElement>(item.label, false, { details });
  const showLabel = tile.w >= 10 && tile.h >= 14;
  const showSize = tile.w >= 11 && tile.h >= 22;
  const showDelta =
    tile.w >= 22 &&
    tile.h >= 30 &&
    item.exclusiveBytes != null &&
    item.exclusiveBytes !== item.logicalBytes;
  const primaryBytes = mode === "exclusive" ? (item.exclusiveBytes ?? item.logicalBytes) : item.logicalBytes;
  const secondaryBytes = mode === "exclusive" ? item.logicalBytes : item.exclusiveBytes;

  return (
    <Pressable
      ref={tip.ref}
      className="sp-treemap-tile"
      data-kind={item.kind}
      data-selected={selected ? "true" : undefined}
      data-drillable={hasChildren ? "true" : undefined}
      style={{
        "--tm-x": `${tile.x}%`,
        "--tm-y": `${tile.y}%`,
        "--tm-w": `${tile.w}%`,
        "--tm-h": `${tile.h}%`,
      } as CSSProperties}
      aria-label={`${item.label} ${formatBytes(primaryBytes)}`}
      onClick={() => onActivate(item)}
      {...tip.bind}
    >
      {showLabel ? (
        <span className="sp-treemap-label">
          {item.locked ? t("common.chart.treemapPrefixLocked") : selected ? t("common.chart.treemapPrefixSelected") : ""}
          {item.label}
        </span>
      ) : null}
      {showSize ? <span className="sp-treemap-size tabular-nums">{formatBytes(primaryBytes)}</span> : null}
      {showDelta && secondaryBytes != null ? (
        <span className="sp-treemap-delta tabular-nums">{formatBytes(secondaryBytes)}</span>
      ) : null}
      {tip.node}
    </Pressable>
  );
}

/** 原生矩形树图画布：支持独占/逻辑双口径切换、分类面包屑下钻及五类柔和材质着色。 */
export function TreemapCanvas({
  items,
  selectedIds,
  onLocateItem,
  ariaLabel,
}: {
  items: readonly TreemapItem[];
  selectedIds?: ReadonlySet<string>;
  onLocateItem: (item: TreemapItem) => void;
  ariaLabel?: string;
}) {
  const { t } = useI18n();
  const [sizeMode, setSizeMode] = useState<TreemapSizeMode>("exclusive");
  const [trail, setTrail] = useState<string[]>([]);

  const activeTrail = useMemo(() => resolveTrail(items, trail), [items, trail]);
  useEffect(() => {
    if (activeTrail.length !== trail.length) {
      setTrail(activeTrail.map((entry) => entry.id));
    }
  }, [activeTrail, trail.length]);

  const currentItems = useMemo(
    () => (activeTrail.length > 0 ? activeTrail[activeTrail.length - 1].children ?? [] : items),
    [activeTrail, items],
  );
  const tiles = useMemo(() => computeSquarifiedLayout(currentItems, sizeMode), [currentItems, sizeMode]);
  const totalBytes = useMemo(() => tiles.reduce((sum, tile) => sum + tile.value, 0), [tiles]);
  const visibleKinds = useMemo(() => {
    const present = new Set(tiles.map((tile) => tile.item.kind));
    return KIND_ORDER.filter((kind) => present.has(kind));
  }, [tiles]);

  const handleActivate = (item: TreemapItem) => {
    if (item.children && item.children.length > 0) {
      setTrail((prev) => [...prev, item.id]);
      return;
    }
    onLocateItem(item);
  };

  return (
    <section className="sp-treemap" aria-label={ariaLabel ?? t("common.chart.treemapAria")}>
      <div className="sp-treemap-bar">
        <nav className="sp-treemap-crumbs" aria-label={t("storage.v2.treemap.breadcrumbAria")}>
          <Pressable
            className="sp-treemap-crumb"
            data-active={activeTrail.length === 0 ? "true" : undefined}
            onClick={() => setTrail([])}
          >
            {t("storage.v2.treemap.rootCrumb")}
          </Pressable>
          {activeTrail.map((crumb, index) => {
            const active = index === activeTrail.length - 1;
            return (
              <span key={crumb.id} className="sp-treemap-crumb-step">
                <MorphIcon name="chevron-right" />
                <Pressable
                  className="sp-treemap-crumb"
                  data-active={active ? "true" : undefined}
                  onClick={() => setTrail(activeTrail.slice(0, index + 1).map((entry) => entry.id))}
                >
                  {crumb.label}
                </Pressable>
              </span>
            );
          })}
        </nav>
        <SegmentedPicker<TreemapSizeMode>
          size="sm"
          ariaLabel={t("storage.v2.treemap.modeAria")}
          value={sizeMode}
          onChange={setSizeMode}
          options={[
            { value: "exclusive", label: t("storage.v2.treemap.modeExclusive") },
            { value: "logical", label: t("storage.v2.treemap.modeLogical") },
          ]}
        />
      </div>

      {tiles.length === 0 ? (
        <div className="sp-treemap-empty">
          <EmptyState summary={t("storage.v2.treemap.empty")} />
        </div>
      ) : (
        <div className="sp-treemap-stage">
          {tiles.map((tile) => (
            <TreemapTileButton
              key={tile.item.id}
              tile={tile}
              selected={Boolean(selectedIds?.has(tile.item.id))}
              mode={sizeMode}
              onActivate={handleActivate}
            />
          ))}
        </div>
      )}

      {tiles.length > 0 ? (
        <footer className="sp-treemap-legend">
          <div className="sp-treemap-legend-kinds">
            {visibleKinds.map((kind) => (
              <span key={kind} className="sp-treemap-legend-item">
                <span className="sp-treemap-swatch" data-kind={kind} aria-hidden="true" />
                <span>{t(kindLabelKey(kind))}</span>
              </span>
            ))}
          </div>
          <span className="sp-treemap-legend-total tabular-nums">{formatBytes(totalBytes)}</span>
        </footer>
      ) : null}
    </section>
  );
}
