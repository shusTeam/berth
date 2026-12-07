import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { berthApi, classifyError, onDesktopEvent, type StructuredUIError } from "../../api/client";
import type { ManagedServiceView } from "../../api/types";
import { Select, TextField } from "../../ui/form";
import { ActionButton, IconButton } from "../../ui/buttons";
import { FeedbackBanner, SkeletonPanel } from "../../ui/overlays";
import { useI18n } from "../../i18n";

export function appendLogWindow(previous: string[], next: string[]): string[] {
  if (previous.length <= next.length && previous.every((line, index) => line === next[index])) return next.slice(previous.length);
  for (let count = Math.min(previous.length, next.length); count > 0; count--) {
    if (next.slice(0, count).every((line, index) => line === previous[previous.length - count + index])) return next.slice(count);
  }
  return next;
}

export type LogInspectorTarget = Pick<ManagedServiceView, "project_id" | "name"> & {
  container_ref?: string;
  since_start?: boolean;
};

export function ServiceLogInspector({ services, target, visible, onSelect, onClose, detached }: {
  services: LogInspectorTarget[];
  target: LogInspectorTarget;
  visible: boolean;
  onSelect: (target: LogInspectorTarget) => void;
  onClose: () => void;
  detached?: boolean;
}) {
  return <LogPane key={(target.container_ref ?? target.project_id) + "/" + target.name} {...{ services, target, visible, onSelect, onClose, detached }} />;
}

function LogPane({ services, target, visible, onSelect, onClose, detached }: Parameters<typeof ServiceLogInspector>[0]) {
  const { t } = useI18n();
  const [lines, setLines] = useState<string[]>([]);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [unread, setUnread] = useState(0);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<StructuredUIError | null>(null);
  const follow = useRef(true);
  const previous = useRef<string[] | null>(null);
  const terminal = useRef<HTMLPreElement>(null);

  const latest = () => {
    follow.current = true;
    setUnread(0);
    if (previous.current) setLines(previous.current);
    if (terminal.current) terminal.current.scrollTop = terminal.current.scrollHeight;
  };

  useEffect(() => {
    if (!visible) return;
    let active = true;
    const session = new URLSearchParams(window.location.search).get("toolSession");
    const watchKey = session ? `tool/${session}/${crypto.randomUUID()}` : crypto.randomUUID();

    const applyLines = (next: string[]) => {
      if (!active) return;
      setError(null);
      setLoadedOnce(true);
      const first = previous.current === null;
      const added = appendLogWindow(previous.current ?? [], next);
      previous.current = next;
      if (added.length || first) {
        const following = follow.current;
        if (!following && !first) setUnread((current) => current + added.length);
        setLines((current) => (following || first ? next : [...current, ...added].slice(-6000)));
      }
    };

    void berthApi
      .subscribeServiceLog(watchKey, target.project_id, target.name, target.container_ref ?? "", target.since_start ?? true)
      .then((next) => {
        if (active) applyLines(next);
        else void berthApi.unsubscribeServiceLog(watchKey).catch(() => undefined);
      })
      .catch((cause) => {
        if (active) setError(classifyError(cause instanceof Error ? cause : String(cause)));
      });

    const off = onDesktopEvent<{ key: string; lines: string[] }>("service-log:changed", (ev) => {
      if (ev.key === watchKey) applyLines(ev.lines ?? []);
    });

    return () => {
      active = false;
      off();
      void berthApi.unsubscribeServiceLog(watchKey).catch(() => undefined);
    };
  }, [target.container_ref, target.project_id, target.name, target.since_start, visible]);

  useLayoutEffect(() => {
    if (follow.current && terminal.current) terminal.current.scrollTop = terminal.current.scrollHeight;
  }, [lines, search]);

  const filtered = search ? lines.filter((line) => line.toLowerCase().includes(search.toLowerCase())) : lines;
  const selectable = services.length > 1;

  return (
    <section
      className={detached ? "inline-log-panel inline-log-panel-detached" : "inline-log-panel"}
      aria-label={t("common.log.aria", { name: target.name })}
    >
      <div className="toolbar-row log-inspector-toolbar">
        <strong>{t("common.log.title", { name: target.name })}</strong>
        {selectable ? (
          <Select
            label={t("common.log.switchService")}
            value={target.name}
            options={(services.some((service) => service.name === target.name) ? services : [target, ...services]).map(
              (service) => ({ value: service.name, label: service.name }),
            )}
            onChange={(name) => {
              const service = services.find((item) => item.name === name);
              if (service) onSelect(service);
            }}
          />
        ) : null}
        <TextField
          type="search"
          className="log-inspector-search"
          aria-label={t("common.log.filterAria")}
          placeholder={t("common.log.filterPlaceholder")}
          value={search}
          onChange={(event) => {
            follow.current = event.target.value === "";
            setSearch(event.target.value);
          }}
        />
        <ActionButton size="sm" onClick={() => { setSearch(""); latest(); }}>
          {unread > 0 ? t("common.log.jumpLatestUnread", { count: unread }) : t("common.log.jumpLatest")}
        </ActionButton>
        {!detached ? <>
          <ActionButton size="sm" onClick={() => void berthApi.openServiceLogWindow(target.project_id, target.name, target.container_ref ?? "", target.since_start ?? true).catch((reason) => setError(classifyError(String(reason))))}>{t("common.openInNewWindow")}</ActionButton>
          <IconButton icon="close" label={t("common.log.collapse")} onClick={onClose} />
        </> : null}
      </div>
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
      {!loadedOnce && !error ? (
        <SkeletonPanel variant="terminal" />
      ) : (
        <pre
          ref={terminal}
          className="log-terminal log-inspector-output inner-scroll ui-focus"
          tabIndex={0}
          onScroll={() => {
            const node = terminal.current;
            if (!node || search) return;
            const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 25;
            follow.current = atBottom;
            if (atBottom && unread > 0) setUnread(0);
          }}
        >
          {filtered.length > 0 ? filtered.join("\n") : t("common.log.empty")}
        </pre>
      )}
    </section>
  );
}
