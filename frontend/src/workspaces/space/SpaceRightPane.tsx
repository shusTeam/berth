import { SpaceCategoryPane } from "./inspector/SpaceCategoryPane";
import { SpacePlacementPane } from "./placement/SpacePlacementPane";
import { SpaceRelocatePane } from "./relocate/SpaceRelocatePane";

export type SpacePaneMode = "placement" | "relocate" | "category";

export function SpaceRightPane({
  mode,
  targetId,
  mountFilter,
  onRetargetCategory,
}: {
  mode: SpacePaneMode;
  targetId?: string;
  mountFilter?: string;
  onRetargetCategory?: (targetId: string, title: string, mount?: string) => void;
}) {
  if (mode === "relocate") return <SpaceRelocatePane />;
  if (mode === "category") {
    return <SpaceCategoryPane key={targetId ?? "category"} targetId={targetId ?? "all"} mountFilter={mountFilter} onRetarget={onRetargetCategory} />;
  }
  return <SpacePlacementPane key={targetId ?? "placement"} targetId={targetId ?? ""} />;
}
