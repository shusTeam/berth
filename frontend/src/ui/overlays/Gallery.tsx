import { useState } from "react";
import { FeedbackBanner } from "./FeedbackBanner";
import { OperationErrors } from "./OperationErrors";
import { EmptyState } from "./EmptyState";
import { SkeletonPanel, SkeletonRows } from "./Skeleton";
import { InlineActivity } from "./InlineActivity";
import { StageProgressBar } from "./StageProgressBar";
import { OverlayDialog } from "./OverlayDialog";
import { FormDialog } from "./FormDialog";
import { ToastPill } from "./ToastPill";
import { ConfirmDialog } from "./ConfirmDialog";
import { InlineConfirmRow } from "./InlineConfirmRow";
import { AnchoredMenu, menuAnchor, type MenuAnchorPoint } from "./AnchoredMenu";
import { Tooltip } from "./useTooltip";
import { ActionButton, IconButton, MorphIcon } from "../buttons";
import { FormPair, FormRow, SegmentedPicker, Select, TextField } from "../form";
import { GalleryRow, GallerySection, GalleryStack } from "../../gallery/layout";

function TestConnectionResult() {
  return (
    <span className="ui-gallery-test-ok">
      <MorphIcon name="check" />
      已连通
      <small>41 ms · Alpine 3.20 · 指纹已记录</small>
    </span>
  );
}

function HostFormExample() {
  const [authKind, setAuthKind] = useState<"key" | "agent" | "password">("key");
  const [env, setEnv] = useState<"dev" | "staging" | "prod">("prod");
  const [cabinet, setCabinet] = useState<"personal" | "data" | "web">("personal");

  return (
    <>
      <div className="ui-gallery-paste">
        <TextField aria-label="粘贴 ssh 命令" defaultValue="ssh -p 2222 deploy@198.51.100.24 -i ~/.ssh/id_ed25519" spellCheck={false} />
        <span className="ui-gallery-paste-result"><MorphIcon name="check" />已识别 4 项</span>
      </div>
      <FormRow label="名称" htmlFor="overlays-gallery-host-name">
        <TextField id="overlays-gallery-host-name" data-autofocus="" defaultValue="hk-edge-01" />
      </FormRow>
      <FormRow label="地址" htmlFor="overlays-gallery-host-address">
        <FormPair
          secondaryLabel="端口"
          secondaryHtmlFor="overlays-gallery-host-port"
          secondary={<TextField id="overlays-gallery-host-port" defaultValue="2222" inputMode="numeric" />}
        >
          <TextField id="overlays-gallery-host-address" defaultValue="198.51.100.24" />
        </FormPair>
      </FormRow>
      <FormRow label="用户" htmlFor="overlays-gallery-host-user">
        <TextField id="overlays-gallery-host-user" defaultValue="deploy" />
      </FormRow>
      <FormRow label="认证">
        <div className="ui-gallery-inline">
          <SegmentedPicker
            ariaLabel="认证方式"
            value={authKind}
            onChange={setAuthKind}
            size="sm"
            options={[{ value: "key", label: "私钥" }, { value: "agent", label: "ssh-agent" }, { value: "password", label: "密码" }]}
          />
          <TextField aria-label="私钥路径" defaultValue="~/.ssh/id_ed25519" />
          <ActionButton size="sm">浏览…</ActionButton>
        </div>
      </FormRow>
      <FormRow label="环境">
        <div className="ui-gallery-inline">
          <SegmentedPicker
            ariaLabel="环境"
            value={env}
            onChange={setEnv}
            size="sm"
            options={[{ value: "dev", label: "开发" }, { value: "staging", label: "测试" }, { value: "prod", label: "生产" }]}
          />
          <span style={{ color: "var(--color-faint)", fontSize: "var(--font-caption)" }}>写操作执行前需确认</span>
        </div>
      </FormRow>
      <FormRow label="机柜">
        <div className="ui-gallery-inline">
          <Select
            label="机柜"
            value={cabinet}
            onChange={setCabinet}
            options={[{ value: "personal", label: "个人" }, { value: "data", label: "数据" }, { value: "web", label: "官网与 API" }]}
          />
        </div>
      </FormRow>
      <div className="ui-gallery-fold-link">
        <MorphIcon name="chevron-right" /> <span>跳板、关联项目与续费</span> <span className="ui-gallery-fold-status">未设置</span>
      </div>
    </>
  );
}

export function OverlaysGallery() {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [formCanSubmit, setFormCanSubmit] = useState(true);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const [menu, setMenu] = useState<MenuAnchorPoint | null>(null);

  const openForm = (valid: boolean) => {
    setFormCanSubmit(valid);
    setFormOpen(true);
  };

  return (
    <GallerySection title="overlays" note="反馈横幅、空态、骨架屏、对话框、菜单与行内确认；主机表单示例复用 form 类别的 FormRow/FormPair。">
      <GalleryRow label="Feedback" align="start">
        <GalleryStack>
          <FeedbackBanner error={{ kind: "success", message: "已同步 3 个项目配置" }} onDismiss={() => undefined} />
          <FeedbackBanner error={{ kind: "info", message: "远程采样每 10 秒推送一次，页面不会额外轮询" }} onDismiss={() => undefined} />
          <FeedbackBanner error={{ kind: "blocked", message: "Git 仓库有未提交改动，已拦截删除；可先提交或移入回收站前再确认" }} onDismiss={() => undefined} dismissLabel="知道了" />
          <FeedbackBanner error={{ kind: "network", message: "扫描超时：没有读到主机负载；检查网络后可重试", detail: "timeout" }} onDismiss={() => undefined} />
        </GalleryStack>
      </GalleryRow>
      <GalleryRow label="OperationErrors">
        <div style={{ flex: 1 }}>
          <OperationErrors
            states={{
              scan: { pending: false, error: { kind: "network", message: "扫描超时：没有读到主机负载；检查网络后可重试", detail: "timeout" } },
              save: { pending: true },
            }}
            onDismiss={() => undefined}
          />
        </div>
      </GalleryRow>
      <GalleryRow label="EmptyState" align="start">
        <div style={{ flex: 1 }}>
          <EmptyState
            icon="server"
            summary="机柜还是空的"
            description="在本机 SSH 配置里找到 3 台，虚线位置是导入后的样子"
            actions={(
              <>
                <ActionButton variant="primary" size="sm">导入 3 台</ActionButton>
                <ActionButton size="sm">手动添加</ActionButton>
              </>
            )}
          >
            <div className="ui-gallery-empty-preview">
              {[
                ["prod-web", "www@203.0.113.30", "~/.ssh/config"],
                ["bastion", "ops@198.51.100.2", "~/.ssh/config"],
                ["lab", "root@192.0.2.77", "config.d/lab"],
              ].map(([name, addr, source]) => (
                <div key={name} className="ui-gallery-empty-row">
                  <span className="ui-gallery-leds"><span /><span /><span /></span>
                  <span><b>{name}</b> <span className="ui-gallery-mono">{addr}</span></span>
                  <span className="ui-gallery-mono">{source}</span>
                </div>
              ))}
              <div className="ui-gallery-empty-row" data-empty="true"><span className="ui-gallery-leds"><span /><span /><span /></span><span>空槽位</span><span /></div>
              <div className="ui-gallery-empty-row" data-empty="true"><span className="ui-gallery-leds"><span /><span /><span /></span><span>空槽位</span><span /></div>
            </div>
          </EmptyState>
        </div>
      </GalleryRow>
      <GalleryRow label="Skeleton" align="start">
        <div style={{ flex: 1 }}><SkeletonRows rows={3} /></div>
        <div style={{ flex: 1 }}><SkeletonPanel variant="table" rows={3} /></div>
        <div style={{ flex: 1 }}><SkeletonPanel variant="form-card" rows={2} /></div>
      </GalleryRow>
      <GalleryRow label="进度">
        <InlineActivity label="正在扫描" detail="3 / 8" />
        <div style={{ flex: 1, minWidth: 241 }}><StageProgressBar total={8} done={3} active={2} warn={1} label="迁移进度" /></div>
      </GalleryRow>
      <GalleryRow label="Tooltip">
        <Tooltip label="这是悬浮说明" shortcut="Ctrl+K" details={["第二行补充信息"]}><span style={{ textDecoration: "underline dotted" }}>悬停查看 Tooltip</span></Tooltip>
      </GalleryRow>
      <GalleryRow label="Dialogs">
        <ActionButton size="sm" onClick={() => setDialogOpen(true)}>打开 OverlayDialog</ActionButton>
        <ActionButton size="sm" variant="primary" onClick={() => openForm(true)}>打开添加主机 FormDialog</ActionButton>
        <ActionButton size="sm" onClick={() => openForm(false)}>打开缺必填 FormDialog</ActionButton>
        <ActionButton size="sm" variant="danger" onClick={() => setConfirmOpen(true)}>打开 ConfirmDialog</ActionButton>
      </GalleryRow>
      <GalleryRow label="AnchoredMenu">
        <IconButton icon="menu" label="打开锚定菜单" onClick={(event) => setMenu(menuAnchor(event))} />
      </GalleryRow>
      <GalleryRow label="InlineConfirm" align="start">
        <div style={{ flex: 1 }}>
          <InlineConfirmRow
            open
            message="确定删除这个缓存目录？文件会移入回收站。"
            confirmLabel="删除"
            confirmation={{ label: "输入 cache 确认", value: confirmText, expected: "cache", onChange: setConfirmText }}
            onConfirm={() => undefined}
            onCancel={() => undefined}
          />
        </div>
      </GalleryRow>
      <ToastPill message="示例操作已完成" tone="ok" />
      <OverlayDialog
        open={dialogOpen}
        label="示例对话框"
        title="示例对话框"
        width="md"
        onCancel={() => setDialogOpen(false)}
        footerStart={(
          <>
            <ActionButton size="sm" variant="ghost" icon="activity">测试连接</ActionButton>
            <TestConnectionResult />
          </>
        )}
        footer={(
          <>
            <ActionButton onClick={() => setDialogOpen(false)}>取消</ActionButton>
            <ActionButton variant="primary" onClick={() => setDialogOpen(false)}>保存</ActionButton>
          </>
        )}
      >
        <p style={{ margin: 0, color: "var(--color-muted)" }}>低频重表单与诊断内容收在应用内对话框；底栏左侧可放就地操作与结果。</p>
        <FeedbackBanner error={{ kind: "info", message: "这是对话框正文内的一行常驻提示" }} />
      </OverlayDialog>
      <FormDialog
        open={formOpen}
        title="添加远程主机"
        onClose={() => setFormOpen(false)}
        onSubmit={() => setFormOpen(false)}
        submitLabel="保存主机"
        canSubmit={formCanSubmit}
        disabledReason="还缺主机地址，补齐后才能保存"
        footerStart={formCanSubmit ? (
          <>
            <ActionButton size="sm" variant="ghost" icon="activity">测试连接</ActionButton>
            <TestConnectionResult />
          </>
        ) : undefined}
      >
        <HostFormExample />
      </FormDialog>
      <ConfirmDialog
        open={confirmOpen}
        title="删除示例缓存"
        items={["C:\\cache\\example"]}
        consequence="目录会移入系统回收站，可以从回收站恢复。"
        confirmLabel="移入回收站"
        danger
        onConfirm={() => setConfirmOpen(false)}
        onCancel={() => setConfirmOpen(false)}
      />
      {menu ? (
        <AnchoredMenu
          anchor={menu}
          label="示例菜单"
          heading="已选 2 台主机"
          onClose={() => setMenu(null)}
          items={[
            { label: "连接", icon: "terminal", shortcut: "Enter", action: () => undefined },
            { label: "在独立窗口连接", icon: "external", action: () => undefined },
            { label: "打开文件", icon: "folder", action: () => undefined },
            { label: "检测连通", icon: "activity", count: 2, action: () => undefined },
            { label: "批量执行命令…", icon: "terminal", shortcut: "Ctrl E", dividerBefore: true, action: () => undefined },
            { label: "复制 ssh 命令", icon: "copy", shortcut: "Ctrl C", action: () => undefined },
            { label: "生产环境", checked: true, action: () => undefined },
            { label: "暂不可用动作", icon: "shield", disabled: true, action: () => undefined },
            { label: "移除主机…", icon: "trash", shortcut: "Del", danger: true, dividerBefore: true, action: () => undefined },
          ]}
        />
      ) : null}
    </GallerySection>
  );
}
