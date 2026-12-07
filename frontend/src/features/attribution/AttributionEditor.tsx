import { useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../../api/client";
import { useProjects } from "../../state/projects";
import { useFeedback } from "../../state/feedback";
import { Disclosure, Select, TextField } from "../../ui/form";
import { ActionButton } from "../../ui/buttons";
import { FeedbackBanner } from "../../ui/overlays";
import { useI18n } from "../../i18n";

export function AttributionEditor({ subject, kind }: { subject: string; kind: "process" | "directory" }) {
  const { t } = useI18n();
  const projectsStore = useProjects();
  const feedbackStore = useFeedback();
  const [project, setProject] = useState("");
  const [path, setPath] = useState(kind === "directory" ? subject : "");
  const [argument, setArgument] = useState("");
  const [label, setLabel] = useState("");
  const [checked, setChecked] = useState<{ raw: string; matches: string[]; conflicts: string[] }>();
  const [error, setError] = useState<StructuredUIError | null>(null);
  const [busy, setBusy] = useState(false);

  const available = projectsStore.fleet?.projects.filter((item) => item.imported && !item.archived) ?? [];
  if (!available.length) return null;

  const selected = available.find((item) => item.id === project);
  const perform = async (operation: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await operation();
    } catch (reason) {
      setError(classifyError(reason instanceof Error ? reason : String(reason)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Disclosure title={t("projects.attribution.disclosureTitle")}>
      <div className="mc-attribution-editor">
        <FeedbackBanner error={error} onDismiss={() => setError(null)} />
        <div className="mc-attribution-grid">
          <Select
            label={t("projects.attribution.selectProject")}
            value={project}
            options={available.map((item) => ({ value: item.id, label: item.name }))}
            onChange={(value) => {
              setProject(value);
              setChecked(undefined);
            }}
          />
          <TextField
            aria-label={t("projects.attribution.pathAria")}
            placeholder={t("projects.attribution.pathPlaceholder")}
            value={path}
            onChange={(event) => {
              setPath(event.currentTarget.value);
              setChecked(undefined);
            }}
          />
          <TextField
            aria-label={t("projects.attribution.labelField")}
            placeholder={t("projects.attribution.labelField")}
            value={label}
            onChange={(event) => {
              setLabel(event.currentTarget.value);
              setChecked(undefined);
            }}
          />
          {kind === "process" ? (
            <TextField
              aria-label={t("projects.attribution.argField")}
              placeholder={t("projects.attribution.argField")}
              value={argument}
              onChange={(event) => {
                setArgument(event.currentTarget.value);
                setChecked(undefined);
              }}
            />
          ) : null}
          <ActionButton
            size="sm"
            variant="secondary"
            disabled={busy || !project || !path.trim() || !label.trim()}
            onClick={() =>
              void perform(async () => {
                const current = await actionApi.read(project, "attribution", "");
                const raw = [
                  current.trim() || "schema = 1",
                  "",
                  "[[rules]]",
                  "id = " + JSON.stringify("rule-" + crypto.randomUUID()),
                  "kind = " + JSON.stringify(kind),
                  "path = " + JSON.stringify(path.trim()),
                  "label = " + JSON.stringify(label.trim()),
                  ...(argument.trim() ? ["argument = " + JSON.stringify(argument.trim())] : []),
                ].join("\n");
                setChecked({ raw, ...(await actionApi.attributionPreview(project, raw)) });
              })
            }
          >
            {t("projects.attribution.previewHit")}
          </ActionButton>
          {checked ? (
            <ActionButton
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  await actionApi.save(project, "attribution", "", checked.raw);
                  setChecked(undefined);
                  feedbackStore.showToast(t("projects.attribution.toastSaved"));
                })
              }
            >
              {t("projects.attribution.saveRule")}
            </ActionButton>
          ) : null}
          {selected && (projectsStore.fleet?.agents.length ?? 0) > 0 ? (
            <ActionButton
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  const agent = projectsStore.fleet?.agents[0];
                  if (!agent) return;
                  await berthApi.invokeAgent(agent.id, selected.local_path, t("projects.attribution.agentReason", { subject }));
                  feedbackStore.showToast(t("projects.attribution.toastAgentDone"));
                })
              }
            >
              {t("projects.attribution.askAgent")}
            </ActionButton>
          ) : null}
        </div>
        {checked ? (
          <ul className="mc-attribution-preview" aria-label={t("projects.attribution.previewAria")}>
            {checked.matches.map((name) => (
              <li key={name}>{name}</li>
            ))}
            {checked.conflicts.map((name) => (
              <li key={name}>{t("projects.attribution.conflictItem", { name })}</li>
            ))}
            {!checked.matches.length && !checked.conflicts.length ? <li>{t("projects.attribution.noMatches")}</li> : null}
          </ul>
        ) : null}
      </div>
    </Disclosure>
  );
}
