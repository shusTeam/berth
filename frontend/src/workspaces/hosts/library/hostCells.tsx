import type { SSHHostProbe, SSHHostView } from "../../../api/types";
import { Readout, StatusLeds, TagPill } from "../../../ui/readouts";
import { describeHostExpiry, envLabel, envTagTone, hostAddress, hostStatusLeds, probePercent } from "../shared/hostUtils";
import { useI18n } from "../../../i18n";

export function HostLedsCell({ host, probe, probing }: { host: SSHHostView; probe?: SSHHostProbe; probing?: boolean }) {
  useI18n();
  return (
    <span className="hs-leds-wrap">
      <StatusLeds leds={hostStatusLeds(host, probe, probing)} />
    </span>
  );
}

export function HostNameCell({ host }: { host: SSHHostView }) {
  useI18n();
  return (
    <span className="hs-host-plate">
      <span className="hs-host-name-row">
        <strong>{host.name}</strong>
        {host.env_tag === "prod" || host.env_tag === "staging" ? (
          <TagPill tone={envTagTone(host.env_tag)} label={envLabel(host.env_tag)} />
        ) : null}
      </span>
      <span className="hs-host-address">{hostAddress(host)}</span>
    </span>
  );
}

export function HostMetricCell({ probe, metric }: { probe: SSHHostProbe | undefined; metric: "cpu" | "mem" | "disk" }) {
  const value = probePercent(probe, metric);
  return <Readout value={value} unit="%" meter={value} />;
}

export function HostLoadCell({ probe }: { probe: SSHHostProbe | undefined }) {
  const cpu = probePercent(probe, "cpu");
  const mem = probePercent(probe, "mem");
  const value = cpu == null || mem == null ? cpu ?? mem : Math.max(cpu, mem);
  return <Readout value={value} unit="%" meter={value} />;
}

export function HostLatencyCell({ probe }: { probe: SSHHostProbe | undefined }) {
  const { t } = useI18n();
  if (!probe?.reachable) return <Readout value={probe ? t("ssh.v2.timeout") : null} tone={probe ? "danger" : "muted"} />;
  return <Readout value={probe.latency_ms || null} unit="ms" tone="muted" />;
}

export function HostDueCell({ host }: { host: SSHHostView }) {
  useI18n();
  const expiry = describeHostExpiry(host);
  if (!expiry) return <span className="hs-due-empty">—</span>;
  return (
    <span className="hs-due" data-tone={expiry.tone} title={expiry.tooltip}>
      {expiry.shortLabel}
    </span>
  );
}
