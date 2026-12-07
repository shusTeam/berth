import { useEffect } from "react";
import { useNav } from "../../state/nav";
import { LocalProjectsView } from "./list/LocalProjectsView";
import { RemoteReposView } from "./remote/RemoteReposView";
import { StarredReposView } from "./starred/StarredReposView";

export function ProjectsWorkspace() {
  const navStore = useNav();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      navStore.setSearchQuery("");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navStore]);

  return (
    <div className="pj-workspace">
      {navStore.projectsTab === "local" ? <LocalProjectsView /> : navStore.projectsTab === "remote" ? <RemoteReposView /> : <StarredReposView />}
    </div>
  );
}
