import { useEffect, useRef } from "react";
import { useNav } from "./nav";
import type { RightPaneContextKey } from "../ui/shell";

/**
 * 列表页登记「当前过滤后可见实体」的 id 列表到 导航上下文的 paneVisibleIds：
 * 右栏默认目标与目标校正只在可见列表内取实体，卸载（离开页面/切换子页签）时自动清除登记。
 *
 * ids 取值与 RightWorkbenchTarget.entityId 相同，每种 kind 的规则：
 * - project：项目 id（fleet projects 的 `p.id`）
 * - host：SSH 主机 id（`h.id`）
 * - ssh-backup-snaps：备份策略 id（policy id）
 * - remote-repo：仓库全名（远端 `name_with_owner` / 星标 `full_name`）
 * - machine-unreg：进程 PID 的十进制字符串（`String(identity.pid)`）
 * - machine-port：端口号的十进制字符串（如 `"9333"`）
 * - machine-container：容器 id（`c.id`）
 * - space-placement：放置项 id（placement item 的 `it.id`）
 * - space-category：回收分类键（如 `"cache"`、`"safe"` 等 SPACE_CATEGORY_LABELS 的键）
 * - activity-run：运行 id（`run.run_id`）
 * - activity-journal：操作 id（`journal.operation_id`）
 * - activity-approval：审批 id（`approval.id`）
 * - plugin-ext / plugin-builtin：插件 id（`p.id`）
 * - env-rule：环境变量键（explained 的 `key`）
 *
 * 注意：一个 contextKey 只登记一份列表（如 activity:running 里 run 与 approval 混排时按行序混放两种 id，
 * 解析时会先按 run 再按 approval 反查）；表单类目标（create/import 等）不参与登记。
 */
export function usePaneVisibleEntities(key: RightPaneContextKey | null, ids: string[]): void {
  const setPaneVisibleIds = useNav().setPaneVisibleIds;
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const joined = ids.join("\n");
  useEffect(() => {
    if (!key) return undefined;
    setPaneVisibleIds(key, idsRef.current);
    return () => setPaneVisibleIds(key, null);
  }, [key, joined, setPaneVisibleIds]);
}
