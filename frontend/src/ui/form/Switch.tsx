import { Switch as BaseSwitch } from "@base-ui/react/switch";

/** 开关：立即生效的设置。 */
export function Switch({ checked, onChange, disabled, label }: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <BaseSwitch.Root className="ui-switch ui-focus" checked={checked} disabled={disabled} aria-label={label}
      onCheckedChange={(next) => onChange(Boolean(next))}>
      <BaseSwitch.Thumb className="ui-switch-thumb" />
    </BaseSwitch.Root>
  );
}
