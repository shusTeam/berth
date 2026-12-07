import { useMemo } from "react";
import { useProjects } from "../../../state/projects";
import { useI18n } from "../../../i18n";

export function useProjectOptions(extraProjectId?: string) {
  const { t } = useI18n();
  const projectsStore = useProjects();
  return useMemo(() => {
    const seen = new Set<string>();
    const opts: { value: string; label: string }[] = [{ value: "", label: t("ssh.form.projectNone") }];
    for (const p of projectsStore.fleet?.projects ?? []) {
      seen.add(p.id);
      opts.push({ value: p.id, label: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id });
    }
    if (extraProjectId && !seen.has(extraProjectId)) {
      opts.push({ value: extraProjectId, label: extraProjectId });
    }
    return opts;
  }, [projectsStore.fleet, extraProjectId, t]);
}
