import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { berthApi, classifyError, onDesktopEvent } from "../api/client";
import type { SSHTerminalSession } from "../api/types";
import { t, useI18n, type MessageKey } from "../i18n";
import { ActionButton, StatusBadge } from "./primitives";
import { closePersistentPaneSession, persistentPaneSessions } from "./sshSessionRegistry";

export { closePersistentPaneSession };

export interface SSHTerminalProps {
  hostId: string;
  hostName?: string;
  sessionKey?: string;
  containerName?: string;
  detached?: boolean;
  confirmed?: boolean;
  onPopout?: () => void;
  onSessionChange?: (sessionId: string | null) => void;
}

type TerminalStatus = "connecting" | "connected" | "reconnecting" | "exited" | "error";

type TerminalNote =
  | { kind: "none" }
  | { kind: "raw"; text: string }
  | { kind: "key"; key: MessageKey; params?: Record<string, string | number> };

const RECONNECT_BACKOFF_MS = [1000, 2000, 5000, 10000];

function hexWithAlpha(color: string, alpha: number): string | undefined {
  const hex = color.trim();
  const full = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (full) {
    const num = Number.parseInt(full[1], 16);
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const short = /^#([0-9a-fA-F]{3})$/.exec(hex);
  if (short) {
    const r = Number.parseInt(short[1][0] + short[1][0], 16);
    const g = Number.parseInt(short[1][1] + short[1][1], 16);
    const b = Number.parseInt(short[1][2] + short[1][2], 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return undefined;
}

function readTerminalAppearance(): { theme: ITheme; fontFamily: string } {
  const style = getComputedStyle(document.documentElement);
  const pick = (name: string) => style.getPropertyValue(name).trim();
  const canvas = pick("--color-canvas");
  const panel = pick("--color-panel");
  const text = pick("--color-text");
  const muted = pick("--color-muted");
  const accent = pick("--color-accent");
  const ok = pick("--color-ok");
  const warn = pick("--color-warn");
  const danger = pick("--color-danger");
  const fontFamily = pick("--font-mono") || 'Consolas, "Cascadia Mono", monospace';

  const theme: ITheme = {};
  if (canvas) {
    theme.background = canvas;
    theme.cursorAccent = canvas;
    theme.black = canvas;
  }
  if (text) {
    theme.foreground = text;
    theme.white = text;
    theme.brightWhite = text;
  }
  if (accent) {
    theme.cursor = accent;
    theme.blue = accent;
    theme.brightBlue = accent;
    theme.cyan = accent;
    theme.brightCyan = accent;
    const selectionBg = hexWithAlpha(accent, 0.28);
    if (selectionBg) theme.selectionBackground = selectionBg;
  }
  if (panel) theme.selectionInactiveBackground = panel;
  if (muted) theme.brightBlack = muted;
  if (ok) {
    theme.green = ok;
    theme.brightGreen = ok;
  }
  if (warn) {
    theme.yellow = warn;
    theme.brightYellow = warn;
  }
  if (danger) {
    theme.red = danger;
    theme.brightRed = danger;
  }
  return { theme, fontFamily };
}

function copyText(text: string): void {
  if (!text) return;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).catch(() => {
      void berthApi.copyToClipboard(text).catch(() => undefined);
    });
    return;
  }
  void berthApi.copyToClipboard(text).catch(() => undefined);
}

export function SSHTerminal({
  hostId,
  hostName,
  sessionKey,
  containerName,
  detached = false,
  confirmed = true,
  onPopout,
  onSessionChange,
}: SSHTerminalProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const sessionIdRef = useRef<string | null>(null);
  const manualClosedRef = useRef(false);
  const retryStepRef = useRef(0);
  const retryTimerRef = useRef<number>(0);

  const { t: tr } = useI18n();
  const effectiveKey = sessionKey || `default:${hostId}:${containerName || "shell"}`;
  const [status, setStatus] = useState<TerminalStatus>("connecting");
  const [statusNote, setStatusNote] = useState<TerminalNote>({ kind: "none" });
  const [sessionMeta, setSessionMeta] = useState({
    baseTitle: hostName || hostId,
    container: containerName || "",
  });
  const [reconnectTick, setReconnectTick] = useState(0);

  useEffect(() => {
    const container = viewportRef.current;
    if (!hostId || !container) {
      setStatus("error");
      setStatusNote({ kind: "key", key: "common.sshTerm.missingHostId" });
      return;
    }

    let disposed = false;
    let activeSessionId = "";
    manualClosedRef.current = false;
    const earlyData = new Map<string, string[]>();
    const pendingExit = new Map<string, string | undefined>();

    setStatus("connecting");
    setStatusNote({ kind: "none" });
    setSessionMeta({ baseTitle: hostName || hostId, container: containerName || "" });

    const { theme, fontFamily } = readTerminalAppearance();
    const term = new Terminal({
      cursorBlink: true,
      fontFamily,
      fontSize: 13,
      scrollback: 5000,
      theme,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);

    const tryFit = () => {
      try {
        fitAddon.fit();
      } catch {
        // jsdom or hidden keep-alive container may have 0 box metrics
      }
    };
    tryFit();

    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      const key = ev.key.toLowerCase();
      const hasModifier = ev.ctrlKey || ev.metaKey;
      if (hasModifier && key === "c" && term.hasSelection()) {
        copyText(term.getSelection());
        term.clearSelection();
        return false;
      }
      if (ev.ctrlKey && ev.shiftKey && key === "c" && term.hasSelection()) {
        copyText(term.getSelection());
        return false;
      }
      if (ev.ctrlKey && ev.shiftKey && key === "v" && typeof navigator !== "undefined" && navigator.clipboard?.readText) {
        void navigator.clipboard
          .readText()
          .then((clip) => {
            if (!disposed && clip && sessionIdRef.current) {
              void berthApi.writeSSHTerminal(sessionIdRef.current, clip).catch(() => undefined);
            }
          })
          .catch(() => undefined);
        return false;
      }
      return true;
    });

    const onDataDisposable = term.onData((data) => {
      if (disposed || !sessionIdRef.current) return;
      void berthApi.writeSSHTerminal(sessionIdRef.current, data).catch(() => undefined);
    });

    const offData = onDesktopEvent<{ session_id: string; data: string }>("ssh-term:data", (payload) => {
      if (disposed || !payload?.session_id) return;
      if (!activeSessionId) {
        const list = earlyData.get(payload.session_id) ?? [];
        list.push(payload.data ?? "");
        earlyData.set(payload.session_id, list);
        return;
      }
      if (payload.session_id === activeSessionId && payload.data) {
        term.write(payload.data);
      }
    });

    const scheduleAutoReconnect = (errMsg: string) => {
      if (disposed || manualClosedRef.current) return;
      if (retryStepRef.current >= RECONNECT_BACKOFF_MS.length) {
        setStatus("exited");
        setStatusNote({ kind: "key", key: "common.sshTerm.connLost", params: { error: errMsg } });
        return;
      }
      const delay = RECONNECT_BACKOFF_MS[retryStepRef.current];
      const sec = Math.round(delay / 1000);
      retryStepRef.current += 1;
      setStatus("reconnecting");
      setStatusNote({ kind: "key", key: "common.sshTerm.reconnectingNote", params: { sec, attempt: retryStepRef.current } });
      term.write(`\r\n${t("common.sshTerm.reconnectingTerm", { error: errMsg, sec })}\r\n`);
      retryTimerRef.current = window.setTimeout(() => {
        if (!disposed) setReconnectTick((tick) => tick + 1);
      }, delay);
    };

    const applyExit = (errMsg?: string) => {
      if (disposed) return;
      persistentPaneSessions.delete(effectiveKey);
      sessionIdRef.current = null;
      onSessionChange?.(null);
      if (errMsg && !manualClosedRef.current) {
        scheduleAutoReconnect(errMsg);
        return;
      }
      setStatus("exited");
      setStatusNote({ kind: "key", key: "common.sshTerm.sessionEnded" });
      term.write(`\r\n${t("common.sshTerm.sessionEndedTerm")}\r\n`);
    };

    const offExit = onDesktopEvent<{ session_id: string; error?: string }>("ssh-term:exit", (payload) => {
      if (disposed || !payload?.session_id) return;
      if (!activeSessionId) {
        pendingExit.set(payload.session_id, payload.error);
        return;
      }
      if (payload.session_id === activeSessionId) {
        applyExit(payload.error);
      }
    });

    const syncResize = () => {
      if (disposed) return;
      tryFit();
      if (sessionIdRef.current && term.cols > 0 && term.rows > 0) {
        void berthApi.resizeSSHTerminal(sessionIdRef.current, term.cols, term.rows).catch(() => undefined);
      }
    };

    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(syncResize) : null;
    ro?.observe(container);

    let rafTheme = 0;
    const mo =
      typeof MutationObserver === "function"
        ? new MutationObserver(() => {
            if (rafTheme) cancelAnimationFrame(rafTheme);
            rafTheme = requestAnimationFrame(() => {
              if (disposed) return;
              const next = readTerminalAppearance();
              term.options.theme = next.theme;
              term.options.fontFamily = next.fontFamily;
            });
          })
        : null;
    mo?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-accent"],
    });

    const bindSession = (session: SSHTerminalSession, replay = "") => {
      if (disposed) return;
      retryStepRef.current = 0;
      activeSessionId = session.session_id;
      sessionIdRef.current = session.session_id;
      persistentPaneSessions.set(effectiveKey, session.session_id);
      onSessionChange?.(session.session_id);
      const baseTitle = session.host_label || hostName || hostId;
      setSessionMeta({ baseTitle, container: session.container || containerName || "" });
      setStatus("connected");
      setStatusNote(replay ? { kind: "key", key: "common.sshTerm.bufferRestored" } : { kind: "none" });

      if (replay) {
        term.write(replay);
      }
      const buffered = earlyData.get(activeSessionId);
      if (buffered) {
        for (const chunk of buffered) {
          if (chunk) term.write(chunk);
        }
        earlyData.clear();
      }
      if (pendingExit.has(activeSessionId)) {
        applyExit(pendingExit.get(activeSessionId));
        pendingExit.clear();
        return;
      }
      tryFit();
      if (term.cols > 0 && term.rows > 0) {
        void berthApi.resizeSSHTerminal(activeSessionId, term.cols, term.rows).catch(() => undefined);
      }
      term.focus();
    };

    const connectOrReattach = async () => {
      const cols = term.cols || 80;
      const rows = term.rows || 24;
      const cachedSid = persistentPaneSessions.get(effectiveKey);
      if (cachedSid && typeof berthApi.attachSSHTerminal === "function") {
        try {
          const attached = await berthApi.attachSSHTerminal(cachedSid, cols, rows);
          if (attached?.session?.session_id) {
            bindSession(attached.session, attached.replay);
            return;
          }
        } catch {
          persistentPaneSessions.delete(effectiveKey);
        }
      }
      const created =
        containerName && typeof berthApi.startSSHContainerTerminal === "function"
          ? await berthApi.startSSHContainerTerminal(hostId, containerName, cols, rows, confirmed)
          : await berthApi.startSSHTerminal(hostId, cols, rows, confirmed);
      bindSession(created, "");
    };

    void connectOrReattach().catch((err) => {
      if (disposed) return;
      const parsed = classifyError(err instanceof Error ? err : String(err));
      setStatus("error");
      setStatusNote({ kind: "raw", text: parsed.message });
    });

    return () => {
      // IMPORTANT: Never call closeSSHTerminal on React component unmount!
      // The daemon keeps the PTY & 64 KB scrollback alive across workspace/tab switches.
      disposed = true;
      if (retryTimerRef.current) window.clearTimeout(retryTimerRef.current);
      if (rafTheme) cancelAnimationFrame(rafTheme);
      mo?.disconnect();
      ro?.disconnect();
      offData();
      offExit();
      onDataDisposable.dispose();
      sessionIdRef.current = null;
      term.dispose();
    };
  }, [hostId, hostName, effectiveKey, containerName, confirmed, reconnectTick, onSessionChange]);

  const handleTerminateSession = () => {
    manualClosedRef.current = true;
    if (retryTimerRef.current) window.clearTimeout(retryTimerRef.current);
    const sid = sessionIdRef.current || persistentPaneSessions.get(effectiveKey);
    persistentPaneSessions.delete(effectiveKey);
    sessionIdRef.current = null;
    onSessionChange?.(null);
    if (sid) {
      void berthApi.closeSSHTerminal(sid).catch(() => undefined);
    }
    setStatus("exited");
    setStatusNote({ kind: "key", key: "common.sshTerm.disconnectedByUser" });
  };

  const sessionLabel = sessionMeta.container
    ? tr("common.sshTerm.hostContainer", { host: sessionMeta.baseTitle, container: sessionMeta.container })
    : sessionMeta.baseTitle;
  const statusNoteText =
    statusNote.kind === "none" ? "" : statusNote.kind === "raw" ? statusNote.text : tr(statusNote.key, statusNote.params);

  const badgeTone =
    status === "connected"
      ? "ok"
      : status === "connecting" || status === "reconnecting"
        ? "info"
        : status === "exited"
          ? "neutral"
          : "danger";
  const badgeLabel =
    status === "connected"
      ? tr("common.sshTerm.status.connected")
      : status === "reconnecting"
        ? tr("common.sshTerm.status.reconnecting")
        : status === "connecting"
          ? tr("common.sshTerm.status.connecting")
          : status === "exited"
            ? tr("common.sshTerm.status.exited")
            : tr("common.sshTerm.status.error");

  return (
    <section
      className={detached ? "ssh-terminal-shell ssh-terminal-shell-detached" : "ssh-terminal-shell"}
      aria-label={tr("common.sshTerm.aria", { label: sessionLabel })}
    >
      <div className="ssh-terminal-toolbar">
        <StatusBadge tone={badgeTone} label={badgeLabel} />
        <span className="collection-note">{sessionLabel}</span>
        {statusNoteText ? <span className="collection-note">{statusNoteText}</span> : null}
        <span className="toolbar-spacer" />
        <ActionButton
          size="sm"
          variant="ghost"
          onClick={() => {
            retryStepRef.current = 0;
            setReconnectTick((tick) => tick + 1);
          }}
        >
          {status === "connected" ? tr("common.sshTerm.refresh") : tr("common.sshTerm.reconnectNow")}
        </ActionButton>
        {status === "connected" ? (
          <ActionButton size="sm" variant="ghost" onClick={handleTerminateSession}>
            {tr("common.sshTerm.disconnect")}
          </ActionButton>
        ) : null}
        {!detached && onPopout ? (
          <ActionButton size="sm" variant="secondary" onClick={onPopout}>
            {tr("common.sshTerm.popout")}
          </ActionButton>
        ) : null}
      </div>
      <div ref={viewportRef} className="ssh-terminal-viewport" />
    </section>
  );
}

export default SSHTerminal;
