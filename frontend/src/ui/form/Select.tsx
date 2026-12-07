import { Select as BaseSelect } from "@base-ui/react/select";
import { MorphIcon } from "../buttons";

/** 下拉选择：选项多于分段控件放得下时使用。 */
export function Select<T extends string>({ value, options, onChange, label, disabled }: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (next: T) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <BaseSelect.Root items={options} value={value} disabled={disabled}
      onValueChange={(next) => { if (typeof next === "string") onChange(next as T); }}>
      <BaseSelect.Trigger className="ui-select-trigger ui-focus" aria-label={label}>
        <BaseSelect.Value />
        <BaseSelect.Icon className="ui-select-icon"><MorphIcon name="chevron-down" /></BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner className="ui-select-positioner" sideOffset={5}>
          <BaseSelect.Popup className="ui-select-popup">
            {options.map((option) => (
              <BaseSelect.Item key={option.value} value={option.value} className="ui-select-item">
                <BaseSelect.ItemText>{option.label}</BaseSelect.ItemText>
                <BaseSelect.ItemIndicator className="ui-select-item-mark"><MorphIcon name="check" /></BaseSelect.ItemIndicator>
              </BaseSelect.Item>
            ))}
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
