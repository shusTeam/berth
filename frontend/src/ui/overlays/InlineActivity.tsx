import { MacSpinner } from "../buttons";

export function InlineActivity({ label, detail }: { label: string; detail?: string }) {
  return (
    <span className="ui-inline-activity" role="status" aria-live="polite">
      <MacSpinner />
      <span>{label}</span>
      {detail ? <span className="tabular-nums">{detail}</span> : null}
    </span>
  );
}
