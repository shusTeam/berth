import { useEffect, useState } from "react";
import { berthApi, classifyError, type StructuredUIError } from "../../../api/client";
import type { SSHHostEntry } from "../../../api/types";
import { useFeedback } from "../../../state/feedback";
import { useHosts } from "../../../state/hosts";
import { useProjects } from "../../../state/projects";
import { ActionButton } from "../../../ui/buttons";
import { TextField } from "../../../ui/form";
import { FeedbackBanner, FormDialog } from "../../../ui/overlays";
import { isHostKeyFailure } from "../shared/SSHHostKeyPanel";
import { HostFormFields } from "../shared/HostFormFields";
import { EMPTY_HOST, failureLabel, normalizeHostEntry, parseSSHCommandInput } from "../shared/hostUtils";
import { useProjectOptions } from "../shared/useProjectOptions";
import { useI18n } from "../../../i18n";

export function AddHostDialog({
  open,
  onClose,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  onSaved?: (hostId: string) => void;
}) {
  const { t } = useI18n();
  const hostsStore = useHosts();
  const projectsStore = useProjects();
  const feedbackStore = useFeedback();
  const [smartInput, setSmartInput] = useState("");
  const [smartParseNote, setSmartParseNote] = useState<string | null>(null);
  const [draft, setDraft] = useState<SSHHostEntry>(EMPTY_HOST);
  const [secretInput, setSecretInput] = useState("");
  const [pasteKeyOpen, setPasteKeyOpen] = useState(false);
  const [pasteKeyName, setPasteKeyName] = useState("id_ed25519");
  const [pasteKeyContent, setPasteKeyContent] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<StructuredUIError | null>(null);

  const { fleet: storeFleet, refreshFleet } = projectsStore;
  useEffect(() => {
    if (open && !storeFleet) void refreshFleet(false);
  }, [open, storeFleet, refreshFleet]);

  const projectOptions = useProjectOptions(draft.project_id);

  const resetForm = () => {
    setDraft(EMPTY_HOST);
    setSecretInput("");
    setSmartInput("");
    setSmartParseNote(null);
    setPasteKeyOpen(false);
    setPasteKeyContent("");
    setError(null);
  };

  const closeDialog = () => {
    resetForm();
    onClose();
  };

  const applySmartInput = (raw: string, explicitClick = false) => {
    const parsed = parseSSHCommandInput(raw);
    if (!parsed) {
      if (explicitClick && raw.trim()) setSmartParseNote(t("ssh.create.parseError"));
      else setSmartParseNote(null);
      return;
    }
    setDraft((cur) => ({
      ...cur,
      host: parsed.host,
      port: parsed.port,
      user: parsed.user ?? (cur.user || "root"),
      auth_mode: parsed.auth_mode ?? cur.auth_mode,
      key_path: parsed.key_path ?? cur.key_path,
      proxy_jump: parsed.proxy_jump ?? cur.proxy_jump,
      name: cur.name.trim() && !explicitClick ? cur.name : parsed.name,
    }));
    setSmartParseNote(
      t("ssh.v2.create.parsedInfo", {
        user: parsed.user || "root",
        host: parsed.host,
        port: parsed.port,
        jump: parsed.proxy_jump ? ` · ${t("ssh.tooltip.jump", { jump: parsed.proxy_jump })}` : "",
        key: parsed.key_path ? t("ssh.create.parsedKey", { path: parsed.key_path }) : "",
      }),
    );
  };

  const pickKey = () => {
    setBusyKey("pickKey");
    setError(null);
    void berthApi
      .pickAndImportSSHKey(draft.name.trim() || draft.host.trim())
      .then((res) => {
        if (!res) return;
        setDraft((cur) => ({ ...cur, key_path: res.key_path, name: cur.name || res.suggested_name || cur.name }));
        feedbackStore.showToast(res.encrypted ? t("ssh.create.importedEncryptedKey", { name: res.file_name }) : t("ssh.create.importedKey", { name: res.file_name }));
      })
      .catch((e) => setError(classifyError(e as Error)))
      .finally(() => setBusyKey(null));
  };

  const importPastedKey = () => {
    setBusyKey("importPasteKey");
    setError(null);
    void berthApi
      .importSSHKeyContent(pasteKeyName.trim() || "imported_key", pasteKeyContent, draft.name.trim() || draft.host.trim())
      .then((res) => {
        setDraft((cur) => ({ ...cur, key_path: res.key_path }));
        setPasteKeyContent("");
        setPasteKeyOpen(false);
        feedbackStore.showToast(res.encrypted ? t("ssh.create.importedEncryptedKey", { name: res.file_name }) : t("ssh.create.importedKey", { name: res.file_name }));
      })
      .catch((e) => setError(classifyError(e as Error)))
      .finally(() => setBusyKey(null));
  };

  const saveHost = async (testAfter: boolean) => {
    setBusyKey(testAfter ? "saveTest" : "save");
    setError(null);
    try {
      const saved = await berthApi.saveSSHHost(normalizeHostEntry({ ...draft, id: "" }), secretInput);
      await hostsStore.refreshSSH();
      if (testAfter) {
        const res = await berthApi.testSSHHost(saved.id);
        if (res.reachable) feedbackStore.showToast(t("ssh.create.testOkToast", { name: saved.name, ms: res.latency_ms, banner: res.banner ? ` · ${res.banner}` : "" }));
        else if (isHostKeyFailure(res)) feedbackStore.showToast(t("ssh.create.savedVerifyKeyToast", { name: saved.name }), "info");
        else feedbackStore.showToast(t("ssh.create.savedTestFailToast", { name: saved.name, reason: res.detail || failureLabel(res.failure) }), "info");
      } else {
        feedbackStore.showToast(t("ssh.create.addedToast", { name: saved.name }));
      }
      resetForm();
      onClose();
      onSaved?.(saved.id);
    } catch (err) {
      setError(classifyError(err as Error));
    } finally {
      setBusyKey(null);
    }
  };

  const canSubmit = Boolean(draft.host.trim());
  const busy = busyKey === "save" || busyKey === "saveTest";

  return (
    <FormDialog
      open={open}
      title={t("ssh.create.panelTitle")}
      width="md"
      onClose={closeDialog}
      onSubmit={() => void saveHost(false)}
      submitLabel={t("ssh.form.saveHostBtn")}
      submitting={busyKey === "save"}
      canSubmit={canSubmit}
      disabledReason={t("ssh.v2.create.disabledNeedHost")}
      footerStart={(
        <ActionButton
          variant="ghost"
          busy={busyKey === "saveTest"}
          disabled={!canSubmit || busy}
          onClick={() => void saveHost(true)}
        >
          {t("ssh.form.saveTestBtn")}
        </ActionButton>
      )}
    >
      <FeedbackBanner error={error} onDismiss={() => setError(null)} />
      <div className="hs-paste-command">
        <TextField
          type="text"
          mono
          variant="dashed"
          aria-label={t("ssh.create.smartInputAria")}
          placeholder={t("ssh.create.smartInputPlaceholder")}
          value={smartInput}
          onChange={(e) => {
            const next = e.target.value;
            setSmartInput(next);
            applySmartInput(next, false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              applySmartInput(smartInput, true);
            }
          }}
        />
        {smartParseNote ? <span className="hs-paste-note">{smartParseNote}</span> : null}
      </div>
      <HostFormFields
        draft={draft}
        onDraftChange={setDraft}
        projectOptions={projectOptions}
        secretInput={secretInput}
        onSecretInputChange={setSecretInput}
        hasExistingSecret={false}
        isEdit={false}
        pasteKeyOpen={pasteKeyOpen}
        onTogglePasteKey={() => setPasteKeyOpen((v) => !v)}
        pasteKeyName={pasteKeyName}
        onPasteKeyNameChange={setPasteKeyName}
        pasteKeyContent={pasteKeyContent}
        onPasteKeyContentChange={setPasteKeyContent}
        keyPickBusy={busyKey === "pickKey"}
        keyImportBusy={busyKey === "importPasteKey"}
        onPickKey={pickKey}
        onImportPasteKey={importPastedKey}
      />
    </FormDialog>
  );
}
