import { useEffect, useRef, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../api/client";
import type { SandboxedPageBundle } from "../api/types";
import { t, useI18n } from "../i18n";
import { useBerthStore } from "../state/BerthStore";
import { EmptyState, FeedbackBanner, SkeletonRows } from "./primitives";

function readDocumentTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "dark") return "dark";
  if (attr === "light") return "light";
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)")?.matches) {
    return "dark";
  }
  return "light";
}

/**
 * 沙箱化第三方插件页面宿主：
 * 严格使用 `sandbox="allow-scripts"`（禁止 `allow-same-origin`），仅通过 postMessage 白名单桥接只读数据。
 */
export function PluginSandboxHost({
  pluginId,
  detached = false,
}: {
  pluginId: string;
  detached?: boolean;
}) {
  useI18n();
  const store = useBerthStore();
  const storeRef = useRef(store);
  storeRef.current = store;

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [theme, setTheme] = useState<"light" | "dark">(() => readDocumentTheme());
  const [bundle, setBundle] = useState<SandboxedPageBundle | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<StructuredUIError | null>(null);

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver !== "function") return undefined;
    const observer = new MutationObserver(() => {
      setTheme(readDocumentTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!pluginId) return undefined;
    let active = true;
    setLoading(true);
    setError(null);
    void berthApi
      .loadExtPluginPage(pluginId, theme)
      .then((res) => {
        if (active) setBundle(res);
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
  }, [pluginId, theme]);

  useEffect(() => {
    if (!bundle) return undefined;
    const onMessage = (ev: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || ev.source !== win) return;
      const data = ev.data as { berthPluginRead?: unknown; reqId?: unknown; pluginId?: unknown } | null;
      if (
        !data ||
        typeof data.berthPluginRead !== "string" ||
        typeof data.reqId !== "string" ||
        data.pluginId !== bundle.plugin_id
      ) {
        return;
      }

      const scope = data.berthPluginRead;
      const reqId = data.reqId;
      const perms = new Set(bundle.permissions ?? []);
      const cur = storeRef.current;

      const reply = (payload: { result?: unknown; error?: string }) => {
        win.postMessage({ berthReply: reqId, ...payload }, "*");
      };

      switch (scope) {
        case "summary":
          reply({
            result: {
              platform: cur.summary?.platform ?? cur.platform,
              version: cur.summary?.version ?? "",
              running_count: cur.summary?.running_count ?? cur.runtime?.running_count ?? 0,
              project_count: cur.fleet?.projects.length ?? 0,
              hot_free_gb: cur.summary?.hot_free_gb ?? null,
            },
          });
          return;
        case "projects":
          if (!perms.has("projects:read") && !perms.has("projects:read-env")) {
            reply({ error: t("common.pluginSandbox.scopeDenied", { scope }) });
            return;
          }
          reply({
            result: (cur.fleet?.projects ?? []).map((p) => ({
              id: p.id,
              name: p.name,
              kind: p.kind,
              running_count: p.running_count,
              service_count: p.service_count,
              branch: p.git?.branch ?? "",
              dirty_count: p.git?.dirty_count ?? 0,
            })),
          });
          return;
        case "runtime":
          if (!perms.has("runtime:read")) {
            reply({ error: t("common.pluginSandbox.scopeDenied", { scope }) });
            return;
          }
          reply({ result: cur.runtime });
          return;
        case "storage":
          if (!perms.has("storage:read")) {
            reply({ error: t("common.pluginSandbox.scopeDenied", { scope }) });
            return;
          }
          reply({ result: cur.volumes ?? [] });
          return;
        case "hosts":
          if (!perms.has("ssh:read")) {
            reply({ error: t("common.pluginSandbox.scopeDenied", { scope }) });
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
          reply({ error: t("common.pluginSandbox.scopeDenied", { scope }) });
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [bundle]);

  if (!pluginId) {
    return <EmptyState summary={t("common.pluginSandbox.missingId")} />;
  }

  return (
    <div className="workspace-stack">
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
      {loading && !bundle ? <SkeletonRows rows={4} /> : null}
      {bundle ? (
        <iframe
          ref={iframeRef}
          className="plugin-sandbox-frame"
          data-detached={detached ? "true" : undefined}
          sandbox="allow-scripts"
          srcDoc={bundle.html}
          title={bundle.title || pluginId}
        />
      ) : null}
    </div>
  );
}
