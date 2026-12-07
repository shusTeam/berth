import { useEffect, useState, type ReactNode } from "react";
import { classifyError, closeToolWindow, currentToolSession, detectClientPlatform, dockToolWindowToMain, getToolWindowState, minimiseToolWindow, onDesktopEvent, setToolWindowPinned, toggleToolWindowMaximise, type DockBackPayload, type StructuredUIError, type ToolWindowState } from "../../api/client";
import { MorphIcon, IconButton, Pressable } from "../buttons";
import { FeedbackBanner } from "../overlays";
import { useI18n } from "../../i18n";

export function CompactWindowBar({
  title,
  leading,
  center,
  tag,
  actions,
  dockBackTarget,
  onDockBack,
}: {
  title: string;
  leading?: ReactNode;
  center?: ReactNode;
  tag?: ReactNode;
  actions?: ReactNode;
  dockBackTarget?: DockBackPayload;
  onDockBack?: () => void;
}) {
  const { t } = useI18n();
  const platform = detectClientPlatform();
  const session = currentToolSession();
  const [state, setState] = useState<ToolWindowState>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<StructuredUIError | null>(null);

  useEffect(() => {
    if (!session) return;
    let active = true;
    let receivedEvent = false;
    const off = onDesktopEvent<ToolWindowState & { session: string }>("tool-window:changed", (next) => {
      if (next.session !== session) return;
      receivedEvent = true;
      setState(next);
    });
    void getToolWindowState(session).then((next) => {
      if (active && !receivedEvent) setState(next);
    }).catch((reason) => {
      if (active && !receivedEvent) setError(classifyError(reason));
    });
    return () => { active = false; off(); };
  }, [session]);

  async function operate(action: (id: string) => Promise<void>) {
    if (!session || pending) return;
    setPending(true);
    setError(null);
    try {
      await action(session);
    } catch (reason) {
      setError(classifyError(reason instanceof Error ? reason : String(reason)));
    } finally {
      setPending(false);
    }
  }

  const maximiseLabel = state?.maximised ? t("common.window.restore") : t("common.window.maximise");
  const handleToggleMaximise = () =>
    void operate(async (id) => {
      const maximised = await toggleToolWindowMaximise(id);
      setState((current) => current && { ...current, maximised });
    });

  return (
    <>
      <header className="compact-winbar" data-platform={platform} data-has-center={center ? "true" : undefined}>
        <div
          className="compact-winbar-left"
          onDoubleClick={() => {
            if (session && state && !pending) handleToggleMaximise();
          }}
        >
          {leading}
          <b>{title}</b>
          {tag}
        </div>
        {center ? <div className="compact-winbar-center titlebar-no-drag">{center}</div> : null}
        <div className="compact-winbar-right titlebar-no-drag">
          {actions}
          {dockBackTarget || onDockBack ? (
            <IconButton
              icon="dock-in"
              label={t("common.window.dockBack")}
              disabled={pending}
              onClick={() => {
                if (onDockBack) {
                  onDockBack();
                  return;
                }
                if (dockBackTarget) {
                  setPending(true);
                  setError(null);
                  void dockToolWindowToMain(session, dockBackTarget)
                    .catch((reason) => setError(classifyError(reason instanceof Error ? reason : String(reason))))
                    .finally(() => setPending(false));
                }
              }}
            />
          ) : null}
          {session ? <IconButton
            icon={state?.pinned ? "pin" : "unpin"}
            label={state?.pinned ? t("common.window.unpin") : t("common.window.pin")}
            disabled={pending || !state}
            onClick={() => void operate(async (id) => {
              const pinned = await setToolWindowPinned(id, !state?.pinned);
              setState((current) => current && { ...current, pinned });
            })}
          /> : null}
          {session && platform !== "darwin" ? (
            <span className="compact-win-controls">
              <Pressable className="win-btn win-btn-min" aria-label={t("common.window.minimise")} title={t("common.window.minimise")} disabled={pending} onClick={() => void operate(minimiseToolWindow)}>
                <MorphIcon name="minimise" />
              </Pressable>
              <Pressable className="win-btn win-btn-max" aria-label={maximiseLabel} title={maximiseLabel} disabled={pending || !state} onClick={handleToggleMaximise}>
                <MorphIcon name={state?.maximised ? "restore" : "maximise"} />
              </Pressable>
              <Pressable className="win-btn win-btn-close compact-winbar-close" aria-label={t("common.window.close")} title={t("common.window.close")} disabled={pending} onClick={() => void operate(closeToolWindow)}>
                <MorphIcon name="close" />
              </Pressable>
            </span>
          ) : null}
        </div>
      </header>
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
    </>
  );
}
