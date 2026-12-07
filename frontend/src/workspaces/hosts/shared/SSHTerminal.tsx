import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { berthApi, classifyError, onDesktopEvent } from "../../../api/client";
import type { SSHTerminalSession } from "../../../api/types";
import { ActionButton } from "../../../ui/buttons";
import { StatusBadge } from "../../../ui/readouts";
import {
  closePersistentPaneSession,
  deletePersistentPaneSession,
  getPersistentPaneSession,
  listClaimedPaneSessionIds,
  setPersistentPaneSession,
} from "./sshSessionRegistry";
import { t as tr, useI18n, type MessageKey } from "../../../i18n";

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
  onCwdChange?: (cwd: string) => void;
}

type TerminalStatus = "connecting" | "connected" | "reconnecting" | "exited" | "error";

type TerminalStatusNote =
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
  onCwdChange,
}: SSHTerminalProps) {
  const { t } = useI18n();
  const viewportRef = useRef<HTMLDivElement>(null);
  const sessionIdRef = useRef<string | null>(null);
  const manualClosedRef = useRef(false);
  const retryStepRef = useRef(0);
  const retryTimerRef = useRef<number>(0);
  const onCwdChangeRef = useRef(onCwdChange);
  onCwdChangeRef.current = onCwdChange;
  const lastCwdRef = useRef("");

  const effectiveKey = sessionKey || `default:${hostId}:${containerName || "shell"}`;
  const [status, setStatus] = useState<TerminalStatus>("connecting");
  const [statusNoteState, setStatusNoteState] = useState<TerminalStatusNote>({ kind: "none" });
  const [hostBaseLabel, setHostBaseLabel] = useState(hostName || hostId);
  const [sessionContainer, setSessionContainer] = useState(containerName || "");
  const [reconnectTick, setReconnectTick] = useState(0);

  useEffect(() => {
    const container = viewportRef.current;
    if (!hostId || !container) {
      setStatus("error");
      setStatusNoteState({ kind: "key", key: "common.sshTerm.missingHostId" });
      return;
    }

    let disposed = false;
    let activeSessionId = "";
    manualClosedRef.current = false;
    lastCwdRef.current = "";
    const earlyData = new Map<string, string[]>();
    const pendingExit = new Map<string, string | undefined>();

    setStatus("connecting");
    setStatusNoteState({ kind: "none" });
    setHostBaseLabel(hostName || hostId);
    setSessionContainer(containerName || "");

    const { theme, fontFamily } = readTerminalAppearance();
    const term = new Terminal({
      cursorBlink: true,
      fontFamily,
      fontSize: 13,
      scrollback: 5000,
      macOptionIsMeta: true,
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
      const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform);
      const copyModifier = isMac ? ev.metaKey && !ev.ctrlKey && !ev.shiftKey : ev.ctrlKey && !ev.metaKey;
      if (copyModifier && key === "c" && term.hasSelection()) {
        copyText(term.getSelection());
        term.clearSelection();
        return false;
      }
      if (!isMac && ev.ctrlKey && ev.shiftKey && key === "c" && term.hasSelection()) {
        copyText(term.getSelection());
        return false;
      }
      if (!isMac && ev.ctrlKey && ev.shiftKey && key === "v" && typeof navigator !== "undefined" && navigator.clipboard?.readText) {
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

    const osc7Disposable = term.parser.registerOscHandler(7, (data) => {
      const match = /^file:\/\/[^/]*(\/.*)$/i.exec(data.trim());
      if (!match) return false;
      try {
        const decoded = decodeURIComponent(match[1]);
        if (decoded.startsWith("/") && decoded !== lastCwdRef.current) {
          lastCwdRef.current = decoded;
          onCwdChangeRef.current?.(decoded);
        }
      } catch {
        // ignore malformed URI escape
      }
      return true;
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
        setStatusNoteState({ kind: "key", key: "common.sshTerm.connLost", params: { error: errMsg } });
        return;
      }
      const delay = RECONNECT_BACKOFF_MS[retryStepRef.current];
      retryStepRef.current += 1;
      setStatus("reconnecting");
      setStatusNoteState({
        kind: "key",
        key: "common.sshTerm.reconnectingNote",
        params: { sec: Math.round(delay / 1000), attempt: retryStepRef.current },
      });
      term.write(`\r\n${tr("common.sshTerm.reconnectingTerm", { error: errMsg, sec: Math.round(delay / 1000) })}\r\n`);
      retryTimerRef.current = window.setTimeout(() => {
        if (!disposed) setReconnectTick((n) => n + 1);
      }, delay);
    };

    const applyExit = (errMsg?: string) => {
      if (disposed) return;
      deletePersistentPaneSession(effectiveKey);
      sessionIdRef.current = null;
      onSessionChange?.(null);
      if (errMsg && !manualClosedRef.current) {
        scheduleAutoReconnect(errMsg);
        return;
      }
      setStatus("exited");
      setStatusNoteState({ kind: "key", key: "common.sshTerm.sessionEnded" });
      term.write(`\r\n${tr("common.sshTerm.sessionEndedTerm")}\r\n`);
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
      setPersistentPaneSession(effectiveKey, session.session_id);
      onSessionChange?.(session.session_id);
      const baseTitle = session.host_label || hostName || hostId;
      setHostBaseLabel(baseTitle);
      setSessionContainer(session.container || containerName || "");
      setStatus("connected");
      setStatusNoteState(replay ? { kind: "key", key: "common.sshTerm.bufferRestored" } : { kind: "none" });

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
      const cachedSid = getPersistentPaneSession(effectiveKey);
      if (cachedSid && typeof berthApi.attachSSHTerminal === "function") {
        try {
          const attached = await berthApi.attachSSHTerminal(cachedSid, cols, rows);
          if (attached?.session?.session_id) {
            bindSession(attached.session, attached.replay);
            return;
          }
        } catch {
          deletePersistentPaneSession(effectiveKey);
        }
      }
      if (
        typeof berthApi.listSSHTerminals === "function" &&
        typeof berthApi.attachSSHTerminal === "function"
      ) {
        try {
          const liveSessions = await berthApi.listSSHTerminals();
          const claimed = listClaimedPaneSessionIds(effectiveKey);
          const wantContainer = containerName || "";
          const match = (liveSessions ?? []).find(
            (s) =>
              s.host_id === hostId &&
              (s.container || "") === wantContainer &&
              !claimed.has(s.session_id),
          );
          if (match) {
            const attached = await berthApi.attachSSHTerminal(match.session_id, cols, rows);
            if (attached?.session?.session_id) {
              bindSession(attached.session, attached.replay);
              return;
            }
          }
        } catch {
          // fall back to opening a new PTY session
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
      setStatusNoteState({ kind: "raw", text: parsed.message });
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
      osc7Disposable.dispose();
      onDataDisposable.dispose();
      sessionIdRef.current = null;
      term.dispose();
    };
  }, [hostId, hostName, effectiveKey, containerName, confirmed, reconnectTick, onSessionChange]);

  const handleTerminateSession = () => {
    manualClosedRef.current = true;
    if (retryTimerRef.current) window.clearTimeout(retryTimerRef.current);
    const sid = sessionIdRef.current || getPersistentPaneSession(effectiveKey);
    deletePersistentPaneSession(effectiveKey);
    sessionIdRef.current = null;
    onSessionChange?.(null);
    if (sid) {
      void berthApi.closeSSHTerminal(sid).catch(() => undefined);
    }
    setStatus("exited");
    setStatusNoteState({ kind: "key", key: "common.sshTerm.disconnectedByUser" });
  };

  const sessionLabel = sessionContainer
    ? t("common.sshTerm.hostContainer", { host: hostBaseLabel, container: sessionContainer })
    : hostBaseLabel;
  const statusNote =
    statusNoteState.kind === "raw"
      ? statusNoteState.text
      : statusNoteState.kind === "key"
        ? t(statusNoteState.key, statusNoteState.params)
        : "";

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
      ? t("common.sshTerm.status.connected")
      : status === "reconnecting"
        ? t("common.sshTerm.status.reconnecting")
        : status === "connecting"
          ? t("common.sshTerm.status.connecting")
          : status === "exited"
            ? t("common.sshTerm.status.exited")
            : t("common.sshTerm.status.error");

  return (
    <section
      className={detached ? "hs-terminal-shell hs-terminal-shell-detached" : "hs-terminal-shell"}
      aria-label={t("common.sshTerm.aria", { label: sessionLabel })}
    >
      <div className="hs-terminal-toolbar">
        <StatusBadge tone={badgeTone} label={badgeLabel} />
        <span className="collection-note">{sessionLabel}</span>
        {statusNote ? <span className="collection-note">{statusNote}</span> : null}
        <span className="toolbar-spacer" />
        <ActionButton
          size="sm"
          variant="ghost"
          onClick={() => {
            retryStepRef.current = 0;
            setReconnectTick((n) => n + 1);
          }}
        >
          {status === "connected" ? t("common.sshTerm.refresh") : t("common.sshTerm.reconnectNow")}
        </ActionButton>
        {status === "connected" ? (
          <ActionButton size="sm" variant="ghost" onClick={handleTerminateSession}>
            {t("common.sshTerm.disconnect")}
          </ActionButton>
        ) : null}
        {!detached && onPopout ? (
          <ActionButton size="sm" variant="secondary" onClick={onPopout}>
            {t("common.sshTerm.popout")}
          </ActionButton>
        ) : null}
      </div>
      <div ref={viewportRef} className="hs-terminal-viewport" />
    </section>
  );
}

export default SSHTerminal;
