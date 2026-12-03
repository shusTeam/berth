import { useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../api/client";
import { useI18n } from "../i18n";
import { useBerthStore } from "../state/BerthStore";
import { Disclosure, Select, TextField } from "../ui/controls";
import { ActionButton, FeedbackBanner } from "../ui/primitives";

export function AttributionEditor({ subject, kind }: { subject: string; kind: "process" | "directory" }) {
  const { t: tr } = useI18n();
  const store = useBerthStore();
  const [project, setProject] = useState("");
  const [path, setPath] = useState(kind === "directory" ? subject : "");
  const [argument, setArgument] = useState("");
  const [label, setLabel] = useState("");
  const [checked, setChecked] = useState<{ raw: string; matches: string[]; conflicts: string[] }>();
  const [error, setError] = useState<StructuredUIError | null>(null);
  const [busy, setBusy] = useState(false);

  const available = store.fleet?.projects.filter((item) => item.imported && !item.archived) ?? [];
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
    <Disclosure title={tr("projects.attribution.disclosureTitle")}>
      <div className="workspace-stack">
        <FeedbackBanner error={error} onDismiss={() => setError(null)} />
        <div className="toolbar-row">
          <Select
            label={tr("projects.attribution.selectProject")}
            value={project}
            options={available.map((item) => ({ value: item.id, label: item.name }))}
            onChange={(value) => {
              setProject(value);
              setChecked(undefined);
            }}
          />
          <TextField
            aria-label={tr("projects.attribution.pathAria")}
            placeholder={tr("projects.attribution.pathPlaceholder")}
            value={path}
            onChange={(event) => {
              setPath(event.currentTarget.value);
              setChecked(undefined);
            }}
          />
          <TextField
            aria-label={tr("projects.attribution.labelField")}
            placeholder={tr("projects.attribution.labelField")}
            value={label}
            onChange={(event) => {
              setLabel(event.currentTarget.value);
              setChecked(undefined);
            }}
          />
          {kind === "process" ? (
            <TextField
              aria-label={tr("projects.attribution.argField")}
              placeholder={tr("projects.attribution.argField")}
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
            {tr("projects.attribution.previewHit")}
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
                  store.showToast(tr("projects.attribution.toastSaved"));
                })
              }
            >
              {tr("projects.attribution.saveRule")}
            </ActionButton>
          ) : null}
          {selected && (store.fleet?.agents.length ?? 0) > 0 ? (
            <ActionButton
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  const agent = store.fleet?.agents[0];
                  if (!agent) return;
                  await berthApi.invokeAgent(agent.id, selected.local_path, tr("projects.attribution.agentReason", { subject }));
                  store.showToast(tr("projects.attribution.toastAgentDone"));
                })
              }
            >
              {tr("projects.attribution.askAgent")}
            </ActionButton>
          ) : null}
        </div>
        {checked ? (
          <ul className="volume-sources" aria-label={tr("projects.attribution.previewAria")}>
            {checked.matches.map((name) => (
              <li key={name}>{name}</li>
            ))}
            {checked.conflicts.map((name) => (
              <li key={name}>{tr("projects.attribution.conflictItem", { name })}</li>
            ))}
            {!checked.matches.length && !checked.conflicts.length ? <li>{tr("projects.attribution.noMatches")}</li> : null}
          </ul>
        ) : null}
      </div>
    </Disclosure>
  );
}
