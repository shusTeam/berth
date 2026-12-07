import { useMemo, useState } from "react";
import { actionApi, berthApi } from "../../../api/client";
import type { ProjectExtensionKind, ProjectExtensions, ProjectBackup } from "../../../api/actions";
import { ActionButton } from "../../../ui/buttons";
import { Disclosure, Select, TextAreaField, TextField } from "../../../ui/form";
import { useFeedback } from "../../../state/feedback";
import { getExtensionLabels } from "./actionUtils";
import { useI18n } from "../../../i18n";

export function ProjectConfigEditor({
  project,
  path,
  tree,
  agents,
  data,
  busy,
  perform,
  onExtensionsChange,
  onBackupsChange,
  onConfigSaved,
}: {
  project: string;
  path: string;
  tree: string;
  agents: { id: string; label: string }[];
  data?: ProjectExtensions;
  busy: boolean;
  perform: (operation: () => Promise<void>) => Promise<void>;
  onExtensionsChange: (value: ProjectExtensions) => void;
  onBackupsChange: (value: ProjectBackup[]) => void;
  onConfigSaved: () => void;
}) {
  const feedbackStore = useFeedback();
  const { t } = useI18n();
  const extensionOptions = useMemo(
    () => Object.entries(getExtensionLabels(t)).map(([key, label]) => ({ value: key, label })),
    [t],
  );
  const [kind, setKind] = useState<ProjectExtensionKind>("action");
  const [editID, setEditID] = useState("");
  const [toml, setToml] = useState("");
  const [matches, setMatches] = useState<{ matches: string[]; conflicts: string[] }>();
  const [agent, setAgent] = useState("");

  return (
    <Disclosure title={t("projects.actions.editConfigDisclosure")}>
      <div className="pj-stack">
        {agents.length ? (
          <div className="pj-row">
            <Select
              label={t("projects.actions.selectAgent")}
              value={agent || agents[0].id}
              options={agents.map(({ id, label }) => ({ value: id, label }))}
              onChange={setAgent}
            />
            <ActionButton
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  await berthApi.invokeAgent(agent || agents[0].id, path, t("projects.actions.agentReason"));
                  onExtensionsChange(await actionApi.extensions(project));
                  onBackupsChange(await actionApi.backups(project, tree));
                  feedbackStore.showToast(t("projects.actions.toastReloadedConfig"));
                })
              }
            >
              {t("projects.actions.askAgentConfig")}
            </ActionButton>
          </div>
        ) : null}

        <div className="pj-row">
          <Select
            label={t("projects.actions.configKind")}
            value={kind}
            options={extensionOptions}
            onChange={(key) => {
              if (key === "action" || key === "attribution" || key === "backups") setKind(key);
            }}
          />
          {kind === "action" ? (
            <TextField
              aria-label={t("projects.actions.actionIdAria")}
              placeholder={t("projects.actions.actionIdPlaceholder")}
              value={editID}
              onChange={(event) => setEditID(event.currentTarget.value)}
            />
          ) : null}
          <ActionButton
            size="sm"
            variant="ghost"
            disabled={busy || (kind === "action" && !editID.trim())}
            disabledReason={kind === "action" && !editID.trim() ? t("projects.v2.needActionIdReason") : busy ? t("projects.v2.otherProjectOpBusy") : undefined}
            onClick={() =>
              void perform(async () => {
                setMatches(undefined);
                setToml(await actionApi.read(project, kind, editID.trim()));
              })
            }
          >
            {t("projects.actions.loadConfigBtn")}
          </ActionButton>
          {kind === "attribution" ? (
            <ActionButton
              size="sm"
              variant="ghost"
              busy={busy}
              disabled={!toml.trim()}
              disabledReason={!toml.trim() ? t("projects.v2.needAttributionTomlReason") : undefined}
              onClick={() => void perform(async () => setMatches(await actionApi.attributionPreview(project, toml)))}
            >
              {t("projects.attribution.previewHit")}
            </ActionButton>
          ) : null}
          <ActionButton
            size="sm"
            variant="primary"
            busy={busy}
            disabled={!toml.trim() || (kind === "action" && !editID.trim())}
            disabledReason={!toml.trim() ? t("projects.v2.needTomlConfigReason") : kind === "action" && !editID.trim() ? t("projects.v2.needActionIdReason") : undefined}
            onClick={() =>
              void perform(async () => {
                await actionApi.save(project, kind, editID.trim(), toml);
                onExtensionsChange(await actionApi.extensions(project));
                onBackupsChange(await actionApi.backups(project, tree));
                onConfigSaved();
                feedbackStore.showToast(t("projects.actions.toastConfigSaved"));
              })
            }
          >
            {t("projects.actions.saveTomlBtn")}
          </ActionButton>
        </div>

        <TextAreaField
          className="pj-config-editor"
          aria-label={t("projects.actions.tomlConfigAria")}
          value={toml}
          onChange={(event) => {
            setMatches(undefined);
            setToml(event.currentTarget.value);
          }}
          spellCheck={false}
        />

        {matches ? (
          <ul className="pj-match-list" aria-label={t("projects.attribution.previewAria")}>
            {matches.matches.map((match) => <li key={match}>{match}</li>)}
            {matches.conflicts.map((match) => <li key={match}>{t("projects.attribution.conflictItem", { name: match })}</li>)}
            {!matches.matches.length && !matches.conflicts.length ? <li>{t("projects.attribution.noMatches")}</li> : null}
          </ul>
        ) : null}

        {kind === "attribution"
          ? Object.values(data?.attribution ?? {}).map((rule) => (
              <div key={rule.id} className="pj-groove-row" title={rule.source.file}>
                {rule.label} · {rule.path}
                {rule.disabled ? t("projects.actions.disabledSuffix") : ""}
              </div>
            ))
          : null}
      </div>
    </Disclosure>
  );
}
