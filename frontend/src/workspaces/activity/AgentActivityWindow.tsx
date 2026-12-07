import { useEffect, useState } from "react";
import { actionApi, classifyError, onDesktopEvent, type StructuredUIError } from "../../api/client";
import type { ActionRun, ApprovalRequest } from "../../api/actions";
import { useI18n } from "../../i18n";
import { ActionButton } from "../../ui/buttons";
import { CompactWindowBar } from "../../ui/shell";
import { ListRow } from "../../ui/data";
import { StatusBadge, StatusLeds } from "../../ui/readouts";
import { EmptyState, FeedbackBanner } from "../../ui/overlays";
import { translateRunStatus } from "./activityUtils";
import { RunDetailPane } from "./RunDetailPane";

export function AgentActivityWindow({ initialRun }: { initialRun: string }) {
  const { t } = useI18n();
  const [runs, setRuns] = useState<ActionRun[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [selectedId, setSelectedId] = useState(initialRun ? `run:${initialRun}` : "");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<StructuredUIError | null>(null);
  const isPopout = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("pop") === "1";

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const [rList, aList] = await Promise.all([
          initialRun && isPopout ? actionApi.run(initialRun).then((r) => [r]) : actionApi.runs(""),
          isPopout ? Promise.resolve([]) : actionApi.approvals().catch(() => []),
        ]);
        if (!active) return;
        setRuns((current) => {
          const byId = new Map(rList.map((run) => [run.run_id, run]));
          for (const run of current) {
            const loaded = byId.get(run.run_id);
            if (!loaded || loaded.status === "running") byId.set(run.run_id, run);
          }
          return [...byId.values()];
        });
        setApprovals(aList);
        const initialSelection = aList[0] ? `ag:${aList[0].id}` : rList[0] ? `run:${rList[0].run_id}` : "";
        setSelectedId((current) => current || initialSelection);
      } catch (err) {
        if (active) setError(classifyError(err as Error));
      }
    };
    void load();
    const offRun = onDesktopEvent<ActionRun>("job:changed", (next) => {
      if (isPopout && initialRun && next.run_id !== initialRun) return;
      setRuns((cur) => {
        const map = new Map(cur.map((x) => [x.run_id, x]));
        map.set(next.run_id, next);
        return [...map.values()].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
      });
    });
    return () => {
      active = false;
      offRun();
    };
  }, [initialRun, isPopout]);

  const resolveInWindow = async (approvalId: string, approved: boolean, sessionMinutes: number) => {
    setBusyId(`ag:${approvalId}`);
    setError(null);
    try {
      await actionApi.resolveApproval(approvalId, approved, sessionMinutes);
      setApprovals((cur) => cur.filter((x) => x.id !== approvalId));
    } catch (err) {
      setError(classifyError(err as Error));
    } finally {
      setBusyId(null);
    }
  };

  const activeRun =
    runs.find((r) => `run:${r.run_id}` === selectedId) ?? (!selectedId.startsWith("ag:") ? runs[0] : undefined);
  const activeApproval = approvals.find((a) => `ag:${a.id}` === selectedId);

  return (
    <main className="activity-window">
      <CompactWindowBar
        title={isPopout && activeRun ? activeRun.title : t("runtime.activity.barTitle")}
        tag={isPopout ? <span className="act-window-tag">{t("settings.activityWin.modeSeparate")}</span> : undefined}
        dockBackTarget={{
          workspace: "activity",
          entity_type: activeRun ? "run" : "",
          entity_id: activeRun?.run_id ?? "",
        }}
      />
      <div className="activity-window-body">
        <FeedbackBanner error={error} onDismiss={() => setError(null)} />
        {isPopout && activeRun ? (
          <RunDetailPane run={activeRun} isPopout onError={setError} />
        ) : (
          <div className="activity-split-shell">
          <aside className="activity-split-list" aria-label={t("runtime.activity.listAria")}>
            {approvals.length > 0 ? (
              <>
                <div className="activity-split-group">{t("runtime.activity.groupPending", { count: approvals.length })}</div>
                {approvals.map((a) => (
                  <ListRow
                    key={a.id}
                    leading={<StatusLeds size="sm" leds={[{ tone: "danger", label: t("settings.v2.activity.ledPending") }]} />}
                    title={`${a.host_id} · ${a.command}`}
                    titleTooltip={`${a.who} @ ${a.host_id}：$ ${a.command}${a.reason ? `（${a.reason}）` : ""}`}
                    selected={selectedId === `ag:${a.id}`}
                    onActivate={() => setSelectedId(`ag:${a.id}`)}
                  />
                ))}
              </>
            ) : null}

            {runs.some((r) => r.status === "running") ? (
              <>
                <div className="activity-split-group">{t("settings.nav.sub.activityRunning")} {runs.filter((r) => r.status === "running").length}</div>
                {runs
                  .filter((r) => r.status === "running")
                  .map((r) => (
                    <ListRow
                      key={r.run_id}
                      leading={<StatusLeds size="sm" leds={[{ tone: "warn", label: t("runtime.common.running") }]} />}
                      title={r.title}
                      titleTooltip={
                        r.steps && r.steps.length > 0
                          ? `${r.title} · ${r.steps.map((s) => s.title).join(" → ")}`
                          : r.stage
                            ? `${r.title} · ${r.stage}`
                            : r.title
                      }
                      meta={`${r.progress_pct ?? 15}%`}
                      selected={selectedId === `run:${r.run_id}`}
                      onActivate={() => setSelectedId(`run:${r.run_id}`)}
                    />
                  ))}
              </>
            ) : null}

            <div className="activity-split-group">{t("runtime.activity.groupRecent", { count: runs.filter((r) => r.status !== "running").length })}</div>
            {runs
              .filter((r) => r.status !== "running")
              .map((r) => {
                const st = translateRunStatus(r.status, t);
                return (
                  <ListRow
                    key={r.run_id}
                    leading={<StatusLeds size="sm" leds={[{ tone: st.led, label: st.label }]} />}
                    title={r.title}
                    titleTooltip={
                      r.steps && r.steps.length > 0
                        ? `${r.title}（${st.label}）· ${r.steps.map((s) => s.title).join(" → ")}`
                        : r.error
                          ? `${r.title} · ${r.error}`
                          : r.title
                    }
                    selected={selectedId === `run:${r.run_id}`}
                    onActivate={() => setSelectedId(`run:${r.run_id}`)}
                  />
                );
              })}
          </aside>

          <section className="activity-split-detail">
            {activeApproval ? (
              <div className="act-approval-detail">
                <div className="act-approval-head">
                  <strong>{t("runtime.activity.prodApprovalHeading")}</strong>
                  <StatusBadge
                    tone="danger"
                    label={
                      activeApproval.env_tag === "prod"
                        ? t("runtime.activity.envProd")
                        : activeApproval.env_tag === "staging"
                          ? t("runtime.activity.envStaging")
                          : t("runtime.activity.envDev")
                    }
                  />
                </div>
                <div className="act-approval-meta">
                  {t("runtime.activity.approvalMeta", { who: activeApproval.who, host: activeApproval.host_id })}
                  {activeApproval.reason ? ` · ${activeApproval.reason}` : ""}
                </div>
                <pre className="act-log-terminal">$ {activeApproval.command}</pre>
                <div className="act-actions-row">
                  <ActionButton
                    variant="primary"
                    busy={busyId === `ag:${activeApproval.id}`}
                    onClick={() => void resolveInWindow(activeApproval.id, true, 0)}
                  >
                    {t("runtime.activity.approveExecBtn")}
                  </ActionButton>
                  <ActionButton
                    variant="secondary"
                    title={t("runtime.activity.approveSessionTip", { who: activeApproval.who, host: activeApproval.host_id })}
                    busy={busyId === `ag:${activeApproval.id}`}
                    onClick={() => void resolveInWindow(activeApproval.id, true, 30)}
                  >
                    {t("runtime.activity.approveSessionBtn")}
                  </ActionButton>
                  <ActionButton
                    variant="ghost"
                    busy={busyId === `ag:${activeApproval.id}`}
                    onClick={() => void resolveInWindow(activeApproval.id, false, 0)}
                  >
                    {t("runtime.activity.rejectBtn")}
                  </ActionButton>
                </div>
              </div>
            ) : activeRun ? (
              <RunDetailPane key={activeRun.run_id} run={activeRun} isPopout={false} onError={setError} />
            ) : (
              <EmptyState summary={t("runtime.activity.selectPrompt")} />
            )}
          </section>
        </div>
        )}
      </div>
    </main>
  );
}
