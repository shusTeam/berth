import { useI18n } from "../../i18n";
import { shortenMiddlePath } from "../../api/viewModels";
import { useCopy } from "./useCopy";
import { Tooltip } from "../overlays";
import { IconButton } from "../buttons";

export function PathChip({ path, maxChars = 42 }: { path: string; maxChars?: number }) {
  const { t } = useI18n();
  const { copied, failed, copy } = useCopy();
  const shortened = shortenMiddlePath(path, maxChars);

  return (
    <span className="ui-path-chip">
      <Tooltip label={shortened !== path ? path : undefined} className="ui-path-chip-tip">
        <span className="ui-path-chip-text">{shortened}</span>
      </Tooltip>
      <IconButton
        icon={copied ? "check" : "copy"}
        label={copied ? t("common.path.copied") : t("common.path.copy", { path })}
        onClick={() => void copy(path)}
      />
      {failed ? <span className="ui-path-chip-fail" role="alert">{t("common.copyFailed")}</span> : null}
    </span>
  );
}
