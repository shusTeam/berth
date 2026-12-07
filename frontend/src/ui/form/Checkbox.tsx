import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import { MorphIcon } from "../buttons";
import { Tooltip } from "../overlays";

/** 勾选框：用于清单里的多选。开关类设置用 Switch。 */
export function Checkbox({ checked, onChange, disabled, disabledReason, label }: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  disabledReason?: string;
  label: string;
}) {
  const box = (
    <BaseCheckbox.Root className="ui-checkbox ui-focus" checked={checked} disabled={disabled} aria-label={label}
      onCheckedChange={(next) => onChange(Boolean(next))}>
      <BaseCheckbox.Indicator className="ui-checkbox-mark"><MorphIcon name="check" /></BaseCheckbox.Indicator>
    </BaseCheckbox.Root>
  );
  if (disabled && disabledReason) {
    return (
      <Tooltip label={disabledReason}>
        <span style={{ display: "inline-flex" }}>{box}</span>
      </Tooltip>
    );
  }
  return box;
}
