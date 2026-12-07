import { useMemo, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../api/client";
import type { SkillTarget } from "../../api/types";
import { useI18n } from "../../i18n";
import { useFeedback } from "../../state/feedback";
import { useSettingsStore } from "../../state/settings";
import { DataTable, Toolbar, EdgeView, type DataTableColumn, type DataTableGroup } from "../../ui/data";
import { Switch } from "../../ui/form";
import { PathChip, StatusBadge } from "../../ui/readouts";
import { EmptyState, FeedbackBanner, Tooltip } from "../../ui/overlays";

type TranslateFn = ReturnType<typeof useI18n>["t"];

function targetStatus(target: SkillTarget, translate: TranslateFn) {
  if (target.state === "injected") return <StatusBadge tone="ok" label={translate("settings.env.skillInjected")} />;
  if (target.state === "conflict") return <StatusBadge tone="warn" label={translate("settings.env.skillConflict")} tooltip={target.detail || target.target_path} />;
  return <StatusBadge tone="neutral" label={translate("settings.env.skillNotInjected")} />;
}

export function AgentTargetsView() {
  const { t } = useI18n();
  const settingsStore = useSettingsStore();
  const feedbackStore = useFeedback();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [localError, setLocalError] = useState<StructuredUIError | null>(null);
  const targets = settingsStore.sync?.skills.targets ?? [];

  const columns = useMemo<DataTableColumn<SkillTarget>[]>(
    () => [
      {
        key: "label",
        header: t("settings.v2.env.colAgentDir"),
        width: "minmax(151px,0.8fr)",
        render: (target) => <strong>{target.label}</strong>,
        sortValue: (target) => target.label,
      },
      {
        key: "path",
        header: t("settings.v2.env.colTargetPath"),
        width: "minmax(201px,1.4fr)",
        render: (target) => (
          <Tooltip label={target.target_path}>
            <PathChip path={target.target_path} maxChars={43} />
          </Tooltip>
        ),
      },
      {
        key: "status",
        header: t("settings.plugins.colStatus"),
        width: "91px",
        align: "right",
        render: (target) => targetStatus(target, t),
      },
      {
        key: "inject",
        header: t("settings.v2.env.colInject"),
        width: "61px",
        align: "right",
        render: (target) => (
          <Switch
            label={t("settings.env.injectSwitchLabel", { label: target.label })}
            checked={target.state === "injected"}
            disabled={busyKey === target.id}
            onChange={(next) => {
              setBusyKey(target.id);
              setLocalError(null);
              const op = next ? berthApi.injectSkill([target.id], true) : berthApi.ejectSkill([target.id]);
              void op
                .then(() => settingsStore.refreshSync(true))
                .then(() => feedbackStore.showToast(next ? t("settings.env.toastSkillInjected", { label: target.label }) : t("settings.env.toastSkillEjected", { label: target.label })))
                .catch((e) => setLocalError(classifyError(e as Error)))
                .finally(() => setBusyKey(null));
            }}
          />
        ),
      },
    ],
    [busyKey, feedbackStore, settingsStore, t],
  );

  const groups = useMemo<DataTableGroup[]>(
    () => [{ key: "agents", label: t("settings.v2.env.agentGroupLabel"), rowIds: targets.map((target) => target.id) }],
    [targets, t],
  );

  return (
    <EdgeView
      toolbar={
        <Toolbar ariaLabel={t("settings.v2.env.agentToolbarAria")}>
          <StatusBadge tone="neutral" label={t("settings.v2.env.agentDetectedCount", { count: targets.length })} />
        </Toolbar>
      }
    >
      <FeedbackBanner error={localError} onDismiss={() => setLocalError(null)} />
      <DataTable
        ariaLabel={t("settings.v2.env.agentTableAria")}
        columns={columns}
        rows={targets}
        groups={groups}
        getRowId={(target) => target.id}
        empty={<EmptyState summary={t("settings.v2.env.agentNoTargets")} actionLabel={t("ssh.import.rescanBtn")} onAction={() => void settingsStore.refreshSync(true)} />}
        contextMenu={(rows) => {
          const target = rows[0];
          if (!target) return [];
          return [
            {
              label: t("settings.v2.env.copyTargetPath"),
              icon: "copy" as const,
              action: () => void navigator.clipboard.writeText(target.target_path).catch(() => undefined),
            },
          ];
        }}
      />
    </EdgeView>
  );
}
