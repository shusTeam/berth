import type { SSHComposeStackFiles, SSHStacksOverview } from "../../../../api/types";
import { ActionButton } from "../../../../ui/buttons";
import { InlineCollapse, SurfacePanel } from "../../../../ui/data";
import { Checkbox, Select, TextAreaField, TextField } from "../../../../ui/form";
import { useI18n } from "../../../../i18n";

export type EditingComposeStack = SSHComposeStackFiles & { yamlDraft: string; envDraft: string };

export function HostDockerCreateStackForm({
  open,
  overview,
  tplId,
  onApplyTemplate,
  newStackName,
  setNewStackName,
  newStackDir,
  setNewStackDir,
  newComposeYAML,
  setNewComposeYAML,
  newEnvContent,
  setNewEnvContent,
  startImmediately,
  setStartImmediately,
  busyKey,
  onCancel,
  onCreate,
}: {
  open: boolean;
  overview: SSHStacksOverview | null;
  tplId: string;
  onApplyTemplate: (nextId: string) => void;
  newStackName: string;
  setNewStackName: (v: string) => void;
  newStackDir: string;
  setNewStackDir: (v: string) => void;
  newComposeYAML: string;
  setNewComposeYAML: (v: string) => void;
  newEnvContent: string;
  setNewEnvContent: (v: string) => void;
  startImmediately: boolean;
  setStartImmediately: (v: boolean) => void;
  busyKey: string | null;
  onCancel: () => void;
  onCreate: () => void;
}) {
  const { t } = useI18n();
  return (
    <InlineCollapse open={open}>
      <SurfacePanel title={t("ssh.docker.newStackPanelTitle")}>
        <div className="workspace-stack">
          <div className="hs-form-grid">
            {(overview?.templates.length ?? 0) > 0 ? (
              <div className="hs-form-field">
                <span className="hs-form-label">{t("ssh.docker.presetTplLabel")}</span>
                <Select
                  label={t("ssh.docker.selectTplAria")}
                  value={tplId}
                  onChange={onApplyTemplate}
                  options={[
                    { value: "", label: t("ssh.docker.blankTpl") },
                    ...(overview?.templates ?? []).map((tpl) => ({ value: tpl.id, label: `${tpl.title}` })),
                  ]}
                />
              </div>
            ) : null}
            <label className="hs-form-field">
              <span className="hs-form-label">{t("ssh.docker.stackNameLabel")}</span>
              <TextField
                aria-label={t("ssh.docker.stackNameAria")}
                placeholder={t("ssh.docker.stackNamePlaceholder")}
                value={newStackName}
                onChange={(e) => {
                  const v = e.target.value;
                  setNewStackName(v);
                  if (!newStackDir || newStackDir.startsWith("/opt/stacks/")) {
                    setNewStackDir(v.trim() ? `/opt/stacks/${v.trim()}` : "");
                  }
                }}
              />
            </label>
            <label className="hs-form-field hs-form-span">
              <span className="hs-form-label">{t("ssh.docker.stackDirLabel")}</span>
              <TextField
                className="tabular-nums"
                aria-label={t("ssh.docker.stackDirLabel")}
                placeholder="/opt/stacks/app"
                value={newStackDir}
                onChange={(e) => setNewStackDir(e.target.value)}
              />
            </label>
            <label className="hs-form-field hs-form-span">
              <span className="hs-form-label">docker-compose.yml</span>
              <TextAreaField
                rows={8}
                className="project-config-editor tabular-nums"
                aria-label={t("ssh.docker.stackYamlAria")}
                value={newComposeYAML}
                onChange={(e) => setNewComposeYAML(e.target.value)}
                spellCheck={false}
              />
            </label>
            <label className="hs-form-field hs-form-span">
              <span className="hs-form-label">{t("ssh.docker.envFileLabel")}</span>
              <TextAreaField
                rows={3}
                className="project-config-editor tabular-nums"
                aria-label={t("ssh.docker.envFileAria")}
                placeholder="KEY=VALUE"
                value={newEnvContent}
                onChange={(e) => setNewEnvContent(e.target.value)}
                spellCheck={false}
              />
            </label>
          </div>
          <div className="hs-form-footer">
            <Checkbox checked={startImmediately} onChange={setStartImmediately} label={t("ssh.docker.startAfterSave")} />
            <span className="toolbar-spacer" />
            <ActionButton size="sm" variant="ghost" onClick={onCancel}>{t("ssh.common.cancel")}</ActionButton>
            <ActionButton
              size="sm"
              variant="primary"
              busy={busyKey === "createStack"}
              disabled={!newStackName.trim() || !newComposeYAML.trim()}
              onClick={onCreate}
            >
              {t("ssh.docker.validateCreateBtn")}
            </ActionButton>
          </div>
        </div>
      </SurfacePanel>
    </InlineCollapse>
  );
}

export function HostDockerEditStackForm({
  editingStack,
  setEditingStack,
  busyKey,
  onClose,
  onSave,
}: {
  editingStack: EditingComposeStack | null;
  setEditingStack: React.Dispatch<React.SetStateAction<EditingComposeStack | null>>;
  busyKey: string | null;
  onClose: () => void;
  onSave: () => void;
}) {
  const { t } = useI18n();
  return (
    <InlineCollapse open={Boolean(editingStack)}>
      {editingStack ? (
        <SurfacePanel
          title={t("ssh.docker.editPanelTitle", { dir: editingStack.stack_dir })}
          meta={t("ssh.docker.editPanelMeta")}
          actions={
            <>
              <ActionButton size="sm" variant="ghost" onClick={onClose}>{t("ssh.common.close")}</ActionButton>
              <ActionButton size="sm" variant="primary" busy={busyKey === "saveStackFiles"} onClick={onSave}>
                {t("ssh.docker.validateSaveBtn")}
              </ActionButton>
            </>
          }
        >
          <div className="workspace-stack">
            <label className="hs-form-field">
              <span className="hs-form-label">{editingStack.compose_path}</span>
              <TextAreaField
                rows={10}
                className="project-config-editor tabular-nums"
                aria-label={t("ssh.docker.editYamlAria")}
                value={editingStack.yamlDraft}
                onChange={(e) => setEditingStack((cur) => (cur ? { ...cur, yamlDraft: e.target.value } : null))}
                spellCheck={false}
              />
            </label>
            <label className="hs-form-field">
              <span className="hs-form-label">{t("ssh.docker.envPathMode", { path: editingStack.env_path })}</span>
              <TextAreaField
                rows={4}
                className="project-config-editor tabular-nums"
                aria-label={t("ssh.docker.editEnvAria")}
                value={editingStack.envDraft}
                onChange={(e) => setEditingStack((cur) => (cur ? { ...cur, envDraft: e.target.value } : null))}
                spellCheck={false}
              />
            </label>
          </div>
        </SurfacePanel>
      ) : null}
    </InlineCollapse>
  );
}
