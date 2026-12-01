import { useState } from "react";
import { actionApi, berthApi, classifyError, type StructuredUIError } from "../api/client";
import { useBerthStore } from "../state/BerthStore";
import { Disclosure, Select, TextField } from "../ui/controls";
import { ActionButton, FeedbackBanner } from "../ui/primitives";

export function AttributionEditor({ subject, kind }: { subject: string; kind: "process" | "directory" }) {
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
    <Disclosure title="修正归属">
      <div className="workspace-stack">
        <FeedbackBanner error={error} onDismiss={() => setError(null)} />
        <div className="toolbar-row">
          <Select
            label="归属项目"
            value={project}
            options={available.map((item) => ({ value: item.id, label: item.name }))}
            onChange={(value) => {
              setProject(value);
              setChecked(undefined);
            }}
          />
          <TextField
            aria-label="工作目录或可执行文件路径"
            placeholder="目录或可执行文件路径"
            value={path}
            onChange={(event) => {
              setPath(event.currentTarget.value);
              setChecked(undefined);
            }}
          />
          <TextField
            aria-label="归属名称"
            placeholder="归属名称"
            value={label}
            onChange={(event) => {
              setLabel(event.currentTarget.value);
              setChecked(undefined);
            }}
          />
          {kind === "process" ? (
            <TextField
              aria-label="启动参数线索"
              placeholder="启动参数线索"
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
            预览命中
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
                  store.showToast("归属规则已保存");
                })
              }
            >
              保存规则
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
                  await berthApi.invokeAgent(agent.id, selected.local_path, "核对项目归属：" + subject);
                  store.showToast("Agent 已返回，请核对项目归属规则");
                })
              }
            >
              交给 Agent 识别
            </ActionButton>
          ) : null}
        </div>
        {checked ? (
          <ul className="volume-sources" aria-label="归属预览">
            {checked.matches.map((name) => (
              <li key={name}>{name}</li>
            ))}
            {checked.conflicts.map((name) => (
              <li key={name}>{name} · 归属待确认</li>
            ))}
            {!checked.matches.length && !checked.conflicts.length ? <li>当前没有命中</li> : null}
          </ul>
        ) : null}
      </div>
    </Disclosure>
  );
}
