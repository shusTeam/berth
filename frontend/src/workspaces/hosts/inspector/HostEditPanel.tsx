import { useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { SSHHostEntry, SSHHostView } from "../../../api/types";
import { shortenMiddlePath } from "../../../api/viewModels";
import { useFeedback } from "../../../state/feedback";
import { useHosts } from "../../../state/hosts";
import { useProjects } from "../../../state/projects";
import { useI18n } from "../../../i18n";
import { InlineCollapse, SurfacePanel } from "../../../ui/data";
import { FeedbackBanner, Tooltip } from "../../../ui/overlays";
import { CopyPill } from "../../../ui/readouts";
import { HostFormFields } from "../shared/HostFormFields";
import {
  EMPTY_HOST,
  buildSSHCommand,
  describeHostAuthTooltip,
  normalizeHostEntry,
} from "../shared/hostUtils";
import { useProjectOptions } from "../shared/useProjectOptions";

function draftFromHost(host: SSHHostView): SSHHostEntry {
  return {
    id: host.id,
    name: host.name,
    group: host.group ?? "",
    starred: Boolean(host.starred),
    host: host.host,
    port: host.port || 22,
    user: host.user || "root",
    auth_mode: host.auth_mode,
    key_path: host.key_path ?? "",
    proxy_jump: host.proxy_jump ?? "",
    project_id: host.project_id ?? "",
    panel_url: host.panel_url ?? "",
    provider: host.provider ?? "",
    expires_at: host.expires_at ?? "",
    billing_cycle: host.billing_cycle ?? "",
    renew_url: host.renew_url ?? "",
    env_tag: host.env_tag || "dev",
    require_confirm: host.require_confirm,
    note: host.note ?? "",
  };
}

export function HostEditPanel({
  host,
  open,
  onClose,
  onAfterSaveTest,
}: {
  host: SSHHostView;
  open: boolean;
  onClose: () => void;
  onAfterSaveTest?: () => Promise<void>;
}) {
  const { t } = useI18n();
  const hostsStore = useHosts();
  const projectsStore = useProjects();
  const feedbackStore = useFeedback();

  const [draft, setDraft] = useState<SSHHostEntry>(() => draftFromHost(host));
  const [secretInput, setSecretInput] = useState("");
  const [pasteKeyOpen, setPasteKeyOpen] = useState(false);
  const [pasteKeyName, setPasteKeyName] = useState("id_ed25519");
  const [pasteKeyContent, setPasteKeyContent] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [editError, setEditError] = useState<StructuredUIError | null>(null);
  const projectOptions = useProjectOptions(draft.project_id);

  useEffect(() => {
    if (!open) {
      setDraft(EMPTY_HOST);
      setSecretInput("");
      setPasteKeyOpen(false);
      setPasteKeyContent("");
      setEditError(null);
      return;
    }
    if (!projectsStore.fleet) void projectsStore.refreshFleet(false);
    setDraft(draftFromHost(host));
    setSecretInput("");
    setPasteKeyOpen(false);
    setPasteKeyContent("");
    setEditError(null);
  }, [open, host, projectsStore]);

  const credentialHint =
    host.auth_mode === "password"
      ? host.has_secret ? t("ssh.detail.credPwdSaved") : t("ssh.detail.credPwdUnsaved")
      : host.auth_mode === "key"
        ? host.key_path
          ? t("ssh.detail.credKeyPath", { path: shortenMiddlePath(host.key_path, 32), secret: host.has_secret ? t("ssh.detail.credKeySecret") : "" })
          : t("ssh.detail.credDefaultKey")
        : t("ssh.detail.credAgent");

  const save = async (testAfter: boolean) => {
    setBusyKey(testAfter ? `saveTestEdit:${host.id}` : `saveEdit:${host.id}`);
    setEditError(null);
    try {
      const saved = await berthApi.saveSSHHost(normalizeHostEntry(draft), secretInput);
      onClose();
      await hostsStore.refreshSSH();
      if (testAfter && onAfterSaveTest) await onAfterSaveTest();
      else feedbackStore.showToast(t("ssh.detail.savedHostToast", { name: saved.name }));
    } catch (err) {
      setEditError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <InlineCollapse open={open}>
      <SurfacePanel title={t("ssh.detail.editPanelTitle")} actions={<CopyPill label={t("ssh.detail.copySshCmd")} value={buildSSHCommand(host)} />}>
        <div className="workspace-stack">
          <div className="toolbar-row">
            <Tooltip label={describeHostAuthTooltip(host)}>
              <span className="slot-role-pill">{credentialHint}</span>
            </Tooltip>
          </div>
          <FeedbackBanner error={editError} onDismiss={() => setEditError(null)} />
          <HostFormFields
            draft={draft}
            onDraftChange={setDraft}
            projectOptions={projectOptions}
            secretInput={secretInput}
            onSecretInputChange={setSecretInput}
            hasExistingSecret={host.has_secret}
            isEdit
            pasteKeyOpen={pasteKeyOpen}
            onTogglePasteKey={() => setPasteKeyOpen((v) => !v)}
            pasteKeyName={pasteKeyName}
            onPasteKeyNameChange={setPasteKeyName}
            pasteKeyContent={pasteKeyContent}
            onPasteKeyContentChange={setPasteKeyContent}
            keyPickBusy={busyKey === `pickKey:${host.id}`}
            keyImportBusy={busyKey === `importPasteKey:${host.id}`}
            busyKey={busyKey}
            onPickKey={() => {
              setBusyKey(`pickKey:${host.id}`);
              setEditError(null);
              void berthApi
                .pickAndImportSSHKey(draft.name.trim() || draft.host.trim())
                .then((res) => {
                  if (!res) return;
                  setDraft((cur) => ({ ...cur, key_path: res.key_path }));
                  feedbackStore.showToast(
                    res.encrypted ? t("ssh.create.importedEncryptedKey", { name: res.file_name }) : t("ssh.create.importedKey", { name: res.file_name }),
                  );
                })
                .catch((e) => setEditError(classifyError(e as Error)))
                .finally(() => setBusyKey(null));
            }}
            onImportPasteKey={() => {
              setBusyKey(`importPasteKey:${host.id}`);
              setEditError(null);
              void berthApi
                .importSSHKeyContent(pasteKeyName.trim() || "imported_key", pasteKeyContent, draft.name.trim() || draft.host.trim())
                .then((res) => {
                  setDraft((cur) => ({ ...cur, key_path: res.key_path }));
                  setPasteKeyContent("");
                  setPasteKeyOpen(false);
                  feedbackStore.showToast(
                    res.encrypted ? t("ssh.create.importedEncryptedKey", { name: res.file_name }) : t("ssh.create.importedKey", { name: res.file_name }),
                  );
                })
                .catch((e) => setEditError(classifyError(e as Error)))
                .finally(() => setBusyKey(null));
            }}
            onCancel={onClose}
            onSave={() => void save(false)}
            onSaveAndTest={() => void save(true)}
          />
        </div>
      </SurfacePanel>
    </InlineCollapse>
  );
}
