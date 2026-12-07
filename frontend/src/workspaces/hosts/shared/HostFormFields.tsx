import type { SSHHostEntry } from "../../../api/types";
import { ActionButton } from "../../../ui/buttons";
import { InlineCollapse } from "../../../ui/data";
import { Checkbox, Disclosure, FormPair, FormRow, SegmentedPicker, Select, TextAreaField, TextField } from "../../../ui/form";
import { useI18n } from "../../../i18n";

export interface HostFormFieldsProps {
  draft: SSHHostEntry;
  onDraftChange: (next: SSHHostEntry) => void;
  projectOptions: { value: string; label: string }[];
  secretInput: string;
  onSecretInputChange: (next: string) => void;
  hasExistingSecret: boolean;
  isEdit: boolean;
  pasteKeyOpen: boolean;
  onTogglePasteKey: () => void;
  pasteKeyName: string;
  onPasteKeyNameChange: (next: string) => void;
  pasteKeyContent: string;
  onPasteKeyContentChange: (next: string) => void;
  keyPickBusy: boolean;
  keyImportBusy: boolean;
  onPickKey: () => void;
  onImportPasteKey: () => void;
  /** 嵌入式编辑态可选动作；对话框添加态由 FormDialog 底栏承载。 */
  busyKey?: string | null;
  onCancel?: () => void;
  onSave?: () => void;
  onSaveAndTest?: () => void;
}

/** 添加/编辑主机共用字段；低频重表单按定稿使用 FormRow/FormPair，按钮由所在对话框或编辑区承载。 */
export function HostFormFields({
  draft,
  onDraftChange,
  projectOptions,
  secretInput,
  onSecretInputChange,
  hasExistingSecret,
  isEdit,
  pasteKeyOpen,
  onTogglePasteKey,
  pasteKeyName,
  onPasteKeyNameChange,
  pasteKeyContent,
  onPasteKeyContentChange,
  keyPickBusy,
  keyImportBusy,
  onPickKey,
  onImportPasteKey,
  busyKey,
  onCancel,
  onSave,
  onSaveAndTest,
}: HostFormFieldsProps) {
  const { t } = useI18n();
  return (
    <div className="hs-host-form">
      <FormRow label={t("ssh.form.nameLabel")} htmlFor="hs-host-name">
        <TextField
          id="hs-host-name"
          type="text"
          placeholder={t("ssh.form.namePlaceholder")}
          value={draft.name}
          onChange={(e) => onDraftChange({ ...draft, name: e.target.value })}
        />
      </FormRow>

      <FormRow label={t("ssh.import.colAddress")}>
        <FormPair
          secondaryLabel={t("ssh.firewall.colPort")}
          secondaryWidth="81px"
          secondary={(
            <TextField
              type="number"
              mono
              aria-label={t("ssh.form.portLabel")}
              placeholder="22"
              min={1}
              max={65535}
              value={draft.port}
              onChange={(e) => {
                const parsed = Number.parseInt(e.target.value, 10);
                onDraftChange({ ...draft, port: Number.isFinite(parsed) ? parsed : 22 });
              }}
            />
          )}
        >
          <TextField
            type="text"
            aria-label={t("ssh.form.hostLabel")}
            placeholder={t("ssh.v2.form.hostPlaceholderShort")}
            value={draft.host}
            onChange={(e) => onDraftChange({ ...draft, host: e.target.value })}
          />
        </FormPair>
      </FormRow>

      <FormRow label={t("ssh.processes.colUser")} htmlFor="hs-host-user">
        <TextField
          id="hs-host-user"
          type="text"
          placeholder="root"
          value={draft.user}
          onChange={(e) => onDraftChange({ ...draft, user: e.target.value })}
        />
      </FormRow>

      <FormRow label={t("ssh.v2.form.authLabelShort")}>
        <div className="hs-form-inline">
          <SegmentedPicker
            size="sm"
            ariaLabel={t("ssh.form.authLabel")}
            value={draft.auth_mode}
            onChange={(auth_mode) => onDraftChange({ ...draft, auth_mode })}
            options={[
              { value: "key", label: t("ssh.v2.form.authKey") },
              { value: "agent", label: "ssh-agent" },
              { value: "password", label: t("ssh.vault.authPwdShort") },
            ]}
          />
          {draft.auth_mode === "key" ? (
            <>
              <TextField
                type="text"
                mono
                aria-label={t("ssh.form.keyPathAria")}
                placeholder="~/.ssh/id_ed25519"
                value={draft.key_path ?? ""}
                onChange={(e) => onDraftChange({ ...draft, key_path: e.target.value })}
              />
              <ActionButton size="sm" busy={keyPickBusy} onClick={onPickKey}>{t("ssh.v2.form.browseBtn")}</ActionButton>
              <ActionButton size="sm" variant="ghost" expanded={pasteKeyOpen} onClick={onTogglePasteKey}>
                {t("ssh.v2.form.pasteBtn")}
              </ActionButton>
            </>
          ) : null}
        </div>
      </FormRow>

      {draft.auth_mode === "key" ? (
        <FormRow label=" ">
          <InlineCollapse open={pasteKeyOpen}>
            <div className="hs-key-paste">
              <div className="hs-form-inline">
                <TextField
                  type="text"
                  mono
                  aria-label={t("ssh.form.keyFileNameAria")}
                  placeholder="prod_ed25519.pem"
                  value={pasteKeyName}
                  onChange={(e) => onPasteKeyNameChange(e.target.value)}
                />
                <ActionButton
                  size="sm"
                  busy={keyImportBusy}
                  disabled={!pasteKeyContent.trim()}
                  onClick={onImportPasteKey}
                >
                  {t("ssh.v2.form.importKeyBtn")}
                </ActionButton>
              </div>
              <TextAreaField
                className="hs-key-paste-content"
                aria-label={t("ssh.form.keyContentLabel")}
                placeholder={t("ssh.form.keyContentPlaceholder")}
                value={pasteKeyContent}
                onChange={(e) => onPasteKeyContentChange(e.target.value)}
                spellCheck={false}
              />
            </div>
          </InlineCollapse>
        </FormRow>
      ) : null}

      {draft.auth_mode === "password" || draft.auth_mode === "key" ? (
        <FormRow label={draft.auth_mode === "password" ? t("ssh.vault.authPwdShort") : t("ssh.form.keyPassLabel")}>
          <TextField
            type="password"
            aria-label={draft.auth_mode === "password" ? t("ssh.form.loginPwdLabel") : t("ssh.form.keyPassLabel")}
            placeholder={
              draft.auth_mode === "password"
                ? isEdit && hasExistingSecret
                  ? t("ssh.v2.form.pwdKeepShort")
                  : t("ssh.v2.form.saveToKeychain")
                : isEdit && hasExistingSecret
                  ? t("ssh.v2.form.passKeepShort")
                  : t("ssh.form.optionalMeta")
            }
            value={secretInput}
            onChange={(e) => onSecretInputChange(e.target.value)}
          />
        </FormRow>
      ) : null}

      <FormRow label={t("ssh.v2.form.envShort")}>
        <div className="hs-form-inline">
          <SegmentedPicker
            size="sm"
            ariaLabel={t("ssh.form.envAria")}
            value={(draft.env_tag as "dev" | "staging" | "prod") || "dev"}
            onChange={(env_tag) => onDraftChange({ ...draft, env_tag, require_confirm: env_tag === "prod" })}
            options={[
              { value: "dev", label: t("ssh.env.dev") },
              { value: "staging", label: t("ssh.env.staging") },
              { value: "prod", label: t("ssh.env.prod") },
            ]}
          />
          {draft.env_tag === "prod" ? <span className="hs-form-note">{t("ssh.v2.form.confirmProdHint")}</span> : null}
        </div>
      </FormRow>

      <FormRow label={t("ssh.v2.rackLabel")} htmlFor="hs-host-group">
        <TextField
          id="hs-host-group"
          type="text"
          placeholder={t("ssh.v2.form.rackPlaceholder")}
          value={draft.group ?? ""}
          onChange={(e) => onDraftChange({ ...draft, group: e.target.value })}
        />
      </FormRow>

      <Disclosure
        title={t("ssh.v2.form.extraSectionShort")}
        meta={[draft.proxy_jump, draft.provider, draft.expires_at].filter(Boolean).join(" · ") || t("ssh.form.billingUnset")}
      >
        <div className="hs-host-form hs-host-form-nested">
          <FormRow label={t("ssh.v2.form.jumpShort")} htmlFor="hs-host-proxy">
            <TextField
              id="hs-host-proxy"
              type="text"
              mono
              placeholder={t("ssh.form.jumpPlaceholder")}
              value={draft.proxy_jump ?? ""}
              onChange={(e) => onDraftChange({ ...draft, proxy_jump: e.target.value })}
            />
          </FormRow>
          <FormRow label={t("ssh.v2.form.projectShort")}>
            <Select
              label={t("ssh.form.projectLabel")}
              value={draft.project_id ?? ""}
              onChange={(val) => onDraftChange({ ...draft, project_id: val })}
              options={projectOptions}
            />
          </FormRow>
          <FormRow label={t("ssh.form.starredMeta")}>
            <Checkbox
              checked={Boolean(draft.starred)}
              onChange={(starred) => onDraftChange({ ...draft, starred })}
              label={t("ssh.form.starCheckbox")}
            />
          </FormRow>
          <FormRow label={t("ssh.v2.form.providerShort")} htmlFor="hs-host-provider">
            <TextField
              id="hs-host-provider"
              type="text"
              placeholder={t("ssh.v2.form.providerPlaceholderShort")}
              value={draft.provider ?? ""}
              onChange={(e) => onDraftChange({ ...draft, provider: e.target.value })}
            />
          </FormRow>
          <FormRow label={t("ssh.v2.form.expiresShort")}>
            <FormPair
              secondaryLabel={t("ssh.v2.form.cycleShort")}
              secondaryWidth="121px"
              secondary={(
                <Select
                  label={t("ssh.form.billingAria")}
                  value={draft.billing_cycle ?? ""}
                  onChange={(billing_cycle) => onDraftChange({ ...draft, billing_cycle })}
                  options={[
                    { value: "", label: t("ssh.form.billingUnset") },
                    { value: "monthly", label: t("ssh.billing.monthly") },
                    { value: "quarterly", label: t("ssh.billing.quarterly") },
                    { value: "yearly", label: t("ssh.billing.yearly") },
                    { value: "3y", label: t("ssh.billing.3y") },
                    { value: "lifetime", label: t("ssh.billing.lifetime") },
                  ]}
                />
              )}
            >
              <TextField
                type="text"
                mono
                aria-label={t("ssh.form.expiresAria")}
                placeholder="YYYY-MM-DD"
                value={draft.expires_at ?? ""}
                onChange={(e) => onDraftChange({ ...draft, expires_at: e.target.value })}
              />
            </FormPair>
          </FormRow>
          <FormRow label={t("ssh.v2.form.renewUrlShort")} htmlFor="hs-host-renew">
            <TextField
              id="hs-host-renew"
              type="url"
              mono
              placeholder="https://billing.example.com"
              value={draft.renew_url ?? ""}
              onChange={(e) => onDraftChange({ ...draft, renew_url: e.target.value })}
            />
          </FormRow>
          <FormRow label={t("ssh.v2.form.panelUrlShort")} htmlFor="hs-host-panel">
            <TextField
              id="hs-host-panel"
              type="url"
              mono
              placeholder="https://panel.example.com"
              value={draft.panel_url ?? ""}
              onChange={(e) => onDraftChange({ ...draft, panel_url: e.target.value })}
            />
          </FormRow>
          <FormRow label={t("ssh.v2.notesShort")} htmlFor="hs-host-note">
            <TextAreaField
              id="hs-host-note"
              rows={2}
              placeholder={t("ssh.form.notePlaceholder")}
              value={draft.note ?? ""}
              onChange={(e) => onDraftChange({ ...draft, note: e.target.value })}
            />
          </FormRow>
        </div>
      </Disclosure>

      {onSave || onCancel || onSaveAndTest ? (
        <div className="hs-form-actions">
          {onCancel ? <ActionButton onClick={onCancel}>{t("ssh.common.cancel")}</ActionButton> : null}
          {onSaveAndTest ? (
            <ActionButton busy={busyKey === "saveTest"} onClick={onSaveAndTest}>{t("ssh.form.saveTestBtn")}</ActionButton>
          ) : null}
          {onSave ? (
            <ActionButton variant="primary" busy={busyKey === "save"} onClick={onSave}>{t("ssh.form.saveHostBtn")}</ActionButton>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
