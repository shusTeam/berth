import { useCallback, useEffect, useRef, useState } from "react";
import { berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../../api/client";
import type { SandboxedPageBundle, SidecarEvent } from "../../api/types";
import { useHosts } from "../../state/hosts";
import { useMachine } from "../../state/machine";
import { useProjects } from "../../state/projects";
import { useSpace } from "../../state/space";
import { EmptyState, FeedbackBanner, SkeletonRows } from "../../ui/overlays";
import { getCopyFailedText, copyText } from "../../ui/readouts";
import { t as tr, useI18n } from "../../i18n";

const SANDBOX_THEME_TOKENS = [
  "--color-canvas",
  "--color-panel",
  "--mat-inspector",
  "--color-border",
  "--color-text",
  "--color-muted",
  "--color-accent",
  "--color-accent-soft",
  "--mat-on-accent",
  "--color-ok",
  "--color-ok-soft",
  "--color-warn",
  "--color-warn-soft",
  "--color-danger",
  "--color-danger-soft",
  "--mat-hover",
  "--mat-sunken",
  "--font-sans",
  "--font-mono",
] as const;

function readDocumentTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "dark" || attr === "light") return attr;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function collectEffectiveThemeTokens(): Record<string, string> {
  if (typeof document === "undefined" || typeof window === "undefined") return {};
  const root = document.documentElement;
  const computed = typeof window.getComputedStyle === "function" ? window.getComputedStyle(root) : null;
  const out: Record<string, string> = {};
  for (const key of SANDBOX_THEME_TOKENS) {
    const raw = (computed?.getPropertyValue(key) || root.style.getPropertyValue(key) || "").trim();
    if (raw) {
      out[key] = raw;
    }
  }
  const userAccent = root.style.getPropertyValue("--user-accent").trim() || computed?.getPropertyValue("--user-accent").trim() || "";
  if (userAccent && userAccent !== "initial") {
    out["--user-accent"] = userAccent;
    out["--color-accent"] = userAccent;
  }
  const userContrast =
    root.style.getPropertyValue("--user-accent-contrast").trim() ||
    computed?.getPropertyValue("--user-accent-contrast").trim() ||
    "";
  if (userContrast && userContrast !== "initial") {
    out["--user-accent-contrast"] = userContrast;
    out["--mat-on-accent"] = userContrast;
  }
  return out;
}

let nextHostSidecarSeq = 0;

function makeHostInstanceId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    }
  } catch {
    // 忽略受限环境异常并回退随机前缀
  }
  return Math.random().toString(36).slice(2, 10) || "host";
}

/**
 * PluginSandboxHost 将社区/本地扩展页面运行在无同源、无网络访问的隔离 iframe 内，
 * 严格使用 `sandbox="allow-scripts"`（禁止 `allow-same-origin`），仅通过 postMessage 白名单桥接只读数据与 Sidecar 流式调用。
 */
export function PluginSandboxHost({
  pluginId,
  detached = false,
}: {
  pluginId: string;
  detached?: boolean;
}) {
  const { t } = useI18n();
  const machineStore = useMachine();
  const projectsStore = useProjects();
  const spaceStore = useSpace();
  const hostsStore = useHosts();
  const storeRef = useRef({
    summary: machineStore.summary,
    platform: machineStore.platform,
    fleet: projectsStore.fleet,
    runtime: machineStore.runtime,
    volumes: spaceStore.volumes,
    sshHosts: hostsStore.sshHosts,
  });
  storeRef.current = {
    summary: machineStore.summary,
    platform: machineStore.platform,
    fleet: projectsStore.fleet,
    runtime: machineStore.runtime,
    volumes: spaceStore.volumes,
    sshHosts: hostsStore.sshHosts,
  };

  const hostInstanceIdRef = useRef<string>(makeHostInstanceId());
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [bundle, setBundle] = useState<SandboxedPageBundle | null>(null);
  const [docSession, setDocSession] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<StructuredUIError | null>(null);

  const pushThemeTokens = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    const theme = readDocumentTheme();
    const tokens = collectEffectiveThemeTokens();
    win.postMessage({ berthThemeTokens: tokens, theme }, "*");
  }, []);

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver !== "function") return undefined;
    const observer = new MutationObserver(() => {
      pushThemeTokens();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "style"],
    });
    const offTheme = onDesktopEvent<unknown>("theme:changed", pushThemeTokens);
    const offAppearance = onDesktopEvent<unknown>("appearance:changed", pushThemeTokens);
    return () => {
      observer.disconnect();
      offTheme();
      offAppearance();
    };
  }, [pushThemeTokens]);

  useEffect(() => {
    // 切换插件时立刻清空旧文档与会话，避免新页加载阻塞/失败期间旧 iframe 继续交互。
    setBundle(null);
    if (!pluginId) {
      setError(null);
      setLoading(false);
      return undefined;
    }
    let active = true;
    setLoading(true);
    setError(null);
    void berthApi
      .loadExtPluginPage(pluginId, readDocumentTheme())
      .then((res) => {
        if (!active) return;
        setBundle(res);
        setDocSession((n) => n + 1);
      })
      .catch((cause) => {
        if (active) setError(classifyError(cause as Error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [pluginId]);

  const activeBundle = bundle && bundle.plugin_id === pluginId ? bundle : null;

  useEffect(() => {
    if (!activeBundle) return undefined;
    let disposed = false;
    const inflightPageReqs = new Set<string>();
    const pageToHostReq = new Map<string, string>();
    const hostToPageReq = new Map<string, string>();

    const onMessage = (ev: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (disposed || !win || ev.source !== win) return;
      const data = ev.data as {
        berthPluginRead?: unknown;
        berthPluginInvoke?: unknown;
        berthPluginCancel?: unknown;
        berthPluginCopyText?: unknown;
        reqId?: unknown;
        replyId?: unknown;
        pluginId?: unknown;
        params?: unknown;
      } | null;
      if (!data || data.pluginId !== activeBundle.plugin_id) {
        return;
      }
      const perms = new Set(activeBundle.permissions ?? []);
      const sameDocWindow = () => !disposed && iframeRef.current?.contentWindow === win;

      if (typeof data.berthPluginInvoke === "string" && typeof data.reqId === "string") {
        const reqId = data.reqId;
        const method = data.berthPluginInvoke;
        if (!perms.has("sidecar:invoke")) {
          win.postMessage({ berthInvokeReply: reqId, error: tr("common.v2.pluginSandbox.missingSidecarPerm") }, "*");
          return;
        }
        if (!reqId) {
          win.postMessage({ berthInvokeReply: reqId, error: tr("common.v2.pluginSandbox.emptyReqId") }, "*");
          return;
        }
        if (inflightPageReqs.has(reqId)) {
          win.postMessage({ berthInvokeReply: reqId, error: tr("common.v2.pluginSandbox.duplicateReqId", { id: reqId }) }, "*");
          return;
        }
        // 由宿主生成跨独立窗口、跨文档会话全局唯一的请求 ID，防止关窗重开或切回后与旧请求 ID 碰撞串流。
        const hostReqId = `w${hostInstanceIdRef.current}-d${docSession}-${++nextHostSidecarSeq}-${reqId}`;
        inflightPageReqs.add(reqId);
        pageToHostReq.set(reqId, hostReqId);
        hostToPageReq.set(hostReqId, reqId);
        if (hostToPageReq.size > 512) {
          for (const candidate of hostToPageReq.keys()) {
            const pReq = hostToPageReq.get(candidate);
            if (!pReq || !inflightPageReqs.has(pReq)) {
              hostToPageReq.delete(candidate);
              if (hostToPageReq.size <= 512) break;
            }
          }
        }
        const paramsObj =
          data.params && typeof data.params === "object" && !Array.isArray(data.params)
            ? (data.params as Record<string, unknown>)
            : {};
        void berthApi
          .invokeExtPluginSidecar(activeBundle.plugin_id, hostReqId, method, paramsObj)
          .then((res) => {
            inflightPageReqs.delete(reqId);
            if (!sameDocWindow()) return;
            win.postMessage({ berthInvokeReply: reqId, result: res?.result ?? null }, "*");
          })
          .catch((err) => {
            inflightPageReqs.delete(reqId);
            if (!sameDocWindow()) return;
            win.postMessage({ berthInvokeReply: reqId, error: classifyError(err).message }, "*");
          });
        return;
      }

      if (typeof data.berthPluginCancel === "string" && typeof data.replyId === "string") {
        const replyId = data.replyId;
        if (!perms.has("sidecar:invoke")) {
          win.postMessage({ berthCancelReply: replyId, error: tr("common.v2.pluginSandbox.missingSidecarPerm") }, "*");
          return;
        }
        const hostReqId = pageToHostReq.get(data.berthPluginCancel);
        if (!hostReqId) {
          win.postMessage({ berthCancelReply: replyId, error: tr("common.v2.pluginSandbox.unknownReqId", { id: data.berthPluginCancel }) }, "*");
          return;
        }
        void berthApi
          .cancelExtPluginSidecar(activeBundle.plugin_id, hostReqId)
          .then(() => {
            if (!sameDocWindow()) return;
            win.postMessage({ berthCancelReply: replyId, ok: true }, "*");
          })
          .catch((err) => {
            if (!sameDocWindow()) return;
            win.postMessage({ berthCancelReply: replyId, error: classifyError(err).message }, "*");
          });
        return;
      }

      if (typeof data.berthPluginCopyText === "string" && typeof data.replyId === "string") {
        const replyId = data.replyId;
        const textToCopy = data.berthPluginCopyText;
        void copyText(textToCopy).then((ok) => {
          if (!sameDocWindow()) return;
          if (ok) {
            win.postMessage({ berthCopyReply: replyId, ok: true }, "*");
          } else {
            win.postMessage({ berthCopyReply: replyId, error: getCopyFailedText() }, "*");
          }
        });
        return;
      }

      if (typeof data.berthPluginRead !== "string" || typeof data.reqId !== "string") {
        return;
      }

      const scope = data.berthPluginRead;
      const reqId = data.reqId;
      const cur = storeRef.current;

      const reply = (payload: { result?: unknown; error?: string }) => {
        if (!sameDocWindow()) return;
        win.postMessage({ berthReply: reqId, ...payload }, "*");
      };

      switch (scope) {
        case "summary":
          reply({
            result: {
              platform: cur.summary?.platform ?? cur.platform,
              version: cur.summary?.version ?? "",
              running_count: cur.summary?.running_count ?? 0,
              hot_free_gb: cur.summary?.hot_free_gb ?? 0,
              min_free_gb: cur.summary?.min_free_gb ?? 0,
            },
          });
          return;
        case "projects":
          if (!perms.has("projects:read") && !perms.has("projects:read-env")) {
            reply({ error: tr("common.pluginSandbox.scopeDenied", { scope }) });
            return;
          }
          reply({
            result: (cur.fleet?.projects ?? []).map((p) => ({
              id: p.id,
              name: p.name,
              kind: p.kind,
              local_path: p.local_path,
              running_count: p.running_count,
              service_count: p.service_count,
              branch: p.git?.branch ?? "",
              dirty_count: p.git?.dirty_count ?? 0,
            })),
          });
          return;
        case "runtime":
          if (!perms.has("processes:read") && !perms.has("ports:read")) {
            reply({ error: tr("common.pluginSandbox.scopeDenied", { scope }) });
            return;
          }
          reply({ result: cur.runtime });
          return;
        case "storage":
          if (!perms.has("storage:read")) {
            reply({ error: tr("common.pluginSandbox.scopeDenied", { scope }) });
            return;
          }
          reply({ result: cur.volumes ?? [] });
          return;
        case "hosts":
          if (!perms.has("ssh:read")) {
            reply({ error: tr("common.pluginSandbox.scopeDenied", { scope }) });
            return;
          }
          reply({
            result: (cur.sshHosts ?? []).map((h) => ({
              id: h.id,
              name: h.name,
              host: h.host,
              port: h.port,
              user: h.user,
              env_tag: h.env_tag ?? "",
            })),
          });
          return;
        default:
          reply({ error: tr("common.pluginSandbox.scopeDenied", { scope }) });
      }
    };

    window.addEventListener("message", onMessage);
    const offSidecar = onDesktopEvent<SidecarEvent>("extplugin:sidecar:event", (ev) => {
      if (disposed || !ev || ev.plugin_id !== activeBundle.plugin_id) return;
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      if (ev.request_id) {
        const pageReqId = hostToPageReq.get(ev.request_id);
        if (!pageReqId) return;
        win.postMessage({ berthSidecarEvent: { ...ev, request_id: pageReqId } }, "*");
        return;
      }
      win.postMessage({ berthSidecarEvent: ev }, "*");
    });
    return () => {
      disposed = true;
      window.removeEventListener("message", onMessage);
      offSidecar();
    };
  }, [activeBundle, docSession]);

  if (!pluginId) {
    return <EmptyState summary={t("common.pluginSandbox.missingId")} />;
  }

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
      {loading && !activeBundle ? <SkeletonRows rows={4} /> : null}
      {activeBundle ? (
        <iframe
          key={`${activeBundle.plugin_id}:${docSession}`}
          ref={iframeRef}
          className="plugin-sandbox-frame"
          data-detached={detached ? "true" : undefined}
          sandbox="allow-scripts"
          srcDoc={activeBundle.html}
          title={activeBundle.title || pluginId}
          onLoad={pushThemeTokens}
        />
      ) : null}
    </div>
  );
}
