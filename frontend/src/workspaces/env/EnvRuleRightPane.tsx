import { useState } from "react";
import { classifyError, type StructuredUIError } from "../../api/client";
import { useI18n } from "../../i18n";
import { usePlugins } from "../../state/plugins";
import { useSettingsStore } from "../../state/settings";
import { ActionButton } from "../../ui/buttons";
import { InspectorActions, InspectorBody, InspectorSection, KeyValueRow } from "../../ui/inspector";
import { PathChip, StatusBadge, TagPill } from "../../ui/readouts";
import { EmptyState, FeedbackBanner } from "../../ui/overlays";
import { formatEffectiveValue } from "./envUtils";

/** 环境规则轻检查器正文：标题由 RightWorkbenchPane 面板头承载。 */
export function EnvRuleRightPane({ ruleKey }: { ruleKey: string }) {
  const { t } = useI18n();
  const settingsStore = useSettingsStore();
  const pluginsStore = usePlugins();
  const [openError, setOpenError] = useState<StructuredUIError | null>(null);
  const ex = (settingsStore.sync?.explained ?? []).find((item) => item.key === ruleKey) ?? null;

  if (!ex) return <EmptyState summary={t("settings.v2.env.ruleNotFound", { key: ruleKey })} />;

  const openFile = (file: string) => {
    void pluginsStore.openWithWinc(file, 1, 1).catch((e) => setOpenError(classifyError(e as Error)));
  };
  const effectiveText = formatEffectiveValue(ex.effective);
  const hasCopyValue =
    ex.effective !== null &&
    ex.effective !== undefined &&
    (typeof ex.effective !== "string" || ex.effective.trim() !== "") &&
    (!Array.isArray(ex.effective) || ex.effective.length > 0);

  return (
    <InspectorBody>
      <FeedbackBanner error={openError} onDismiss={() => setOpenError(null)} />
      <InspectorActions>
        {ex.winning_file ? (
          <ActionButton size="sm" variant="primary" icon="external" onClick={() => openFile(ex.winning_file)}>
            {t("settings.v2.env.openSourceFile")}
          </ActionButton>
        ) : (
          <ActionButton size="sm" variant="primary" disabled disabledReason={t("settings.v2.env.builtinNoSourceReason")}>
            {t("settings.v2.env.openSourceFile")}
          </ActionButton>
        )}
      </InspectorActions>
      <InspectorSection title={t("settings.v2.env.effectiveSection")}>
        <KeyValueRow label={t("settings.env.colConfigKey")} value={ex.key} mono copyValue={ex.key} />
        <KeyValueRow label={t("settings.env.colWinningLayer")} value={ex.winning_layer} />
        <KeyValueRow label={t("settings.env.colEffectiveValue")} value={effectiveText} mono copyValue={hasCopyValue ? effectiveText : undefined} />
        <KeyValueRow
          label={t("settings.env.colSourceFile")}
          value={ex.winning_file ? <PathChip path={ex.winning_file} maxChars={33} /> : <TagPill tone="muted" label={t("settings.v2.env.builtinDefaultTag")} />}
        />
      </InspectorSection>
      {typeof ex.effective === "object" && ex.effective !== null ? (
        <InspectorSection title={t("settings.v2.env.structuredValueSection")}>
          <pre className="ev-inspector-json">{JSON.stringify(ex.effective, null, 2)}</pre>
        </InspectorSection>
      ) : null}
      <InspectorSection title={t("settings.v2.env.overrideChainSection")} meta="builtin < sync < user < projects < local">
        {(ex.chain ?? []).length === 0 ? (
          <KeyValueRow label={t("settings.v2.env.overrideChainLabel")} value={t("settings.v2.env.noOverrideChain")} />
        ) : (
          ex.chain.map((step, idx) => (
            <KeyValueRow
              key={`${step.layer}:${step.file}:${idx}`}
              label={step.layer}
              value={formatEffectiveValue(step.value)}
              mono
              tone={step.layer === ex.winning_layer ? "ok" : undefined}
              end={
                step.layer === ex.winning_layer ? (
                  <StatusBadge tone="ok" label={t("settings.v2.env.layerWinner")} />
                ) : step.file ? (
                  <ActionButton size="sm" variant="ghost" onClick={() => openFile(step.file)}>
                    {t("settings.palette.hintOpen")}
                  </ActionButton>
                ) : undefined
              }
            />
          ))
        )}
      </InspectorSection>
    </InspectorBody>
  );
}
