import { useEffect, useRef } from "react";
import { useI18n } from "../i18n";
import { IconButton } from "./primitives";
import { getCopyFailedText, useCopy } from "./useCopy";

/**
 * 可核对代码块：等宽、可整段选中、带复制按钮。
 * size="display" 给设备验证码（--font-display），size="body" 给指纹等需要逐段核对的长串（--font-body）。
 * autoCopy 在 value 出现或变化时自动复制一次；复制失败会在块下方给出提示，不静默吞掉。
 */
export function VerifyCode({
  value,
  size = "body",
  label,
  autoCopy = false,
}: {
  value: string;
  size?: "display" | "body";
  label?: string;
  autoCopy?: boolean;
}) {
  const { t } = useI18n();
  const { copied, failed, copy } = useCopy();
  const autoCopied = useRef("");

  useEffect(() => {
    if (!autoCopy || !value || autoCopied.current === value) return;
    autoCopied.current = value;
    void copy(value);
  }, [autoCopy, value, copy]);

  return (
    <div className="verify-code-wrap">
      <div className="verify-code" data-size={size} aria-label={label}>
        <code className="verify-code-text tabular-nums">{value}</code>
        <IconButton
          icon={copied ? "check" : "copy"}
          label={copied ? t("common.copied") : failed ? t("common.retryCopy") : label ? t("common.copyWithLabel", { label }) : t("common.copy")}
          onClick={() => void copy(value)}
        />
      </div>
      {failed ? (
        <span className="verify-code-fail" role="alert">
          {getCopyFailedText()}
        </span>
      ) : null}
    </div>
  );
}
