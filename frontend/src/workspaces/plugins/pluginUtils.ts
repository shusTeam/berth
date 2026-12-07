import type { OpenerSpec, OpenerView } from "../../api/types";
import { t } from "../../i18n";

export type CustomOpenerSpec = OpenerSpec & {
  candidates?: Record<string, string[]>;
};

export function toCustomOpenerSpec(view: OpenerView, platform: "windows" | "darwin"): CustomOpenerSpec {
  return {
    id: view.id,
    label: view.label,
    kind: view.kind,
    platforms: view.platforms,
    args_template: view.args_template,
    candidates: view.detected_bin ? { [platform]: [view.detected_bin] } : undefined,
  };
}

export function getPluginCategoryLabel(category: string, translate = t): string {
  switch (category) {
    case "editor": return translate("settings.plugins.cat.editor");
    case "git": return translate("settings.plugins.cat.git");
    case "ssh": return translate("settings.plugins.cat.ssh");
    case "docker": return translate("settings.plugins.cat.docker");
    case "database": return translate("settings.plugins.cat.database");
    case "search": return translate("settings.plugins.cat.search");
    case "page": return translate("settings.plugins.cat.page");
    default: return translate("settings.plugins.cat.other");
  }
}

export function getOpenerKinds(translate = t): { kind: "editor" | "terminal" | "ssh" | "database" | "browser"; title: string }[] {
  return [
    { kind: "editor", title: translate("settings.plugins.openerKind.editor") },
    { kind: "terminal", title: translate("settings.plugins.openerKind.terminal") },
    { kind: "ssh", title: translate("settings.plugins.openerKind.ssh") },
    { kind: "database", title: translate("settings.plugins.openerKind.database") },
    { kind: "browser", title: translate("settings.plugins.openerKind.browser") },
  ];
}
