import type { BadgeTone } from "./primitives";

export type DistroTone = "orange" | "red" | "blue" | "teal" | "indigo" | "green" | "neutral";

interface DistroSpec {
  id: string;
  label: string;
  tone: DistroTone;
}

export function detectDistroSpec(distroId?: string, osText?: string): DistroSpec {
  const raw = `${distroId ?? ""} ${osText ?? ""}`.toLowerCase();
  if (raw.includes("ubuntu")) return { id: "ubuntu", label: "Ubuntu", tone: "orange" };
  if (raw.includes("debian")) return { id: "debian", label: "Debian", tone: "red" };
  if (raw.includes("alpine")) return { id: "alpine", label: "Alpine", tone: "blue" };
  if (raw.includes("rocky")) return { id: "rocky", label: "Rocky", tone: "green" };
  if (raw.includes("alma")) return { id: "alma", label: "AlmaLinux", tone: "teal" };
  if (raw.includes("centos") || raw.includes("rhel") || raw.includes("redhat")) return { id: "centos", label: "RHEL/CentOS", tone: "indigo" };
  if (raw.includes("fedora")) return { id: "fedora", label: "Fedora", tone: "blue" };
  if (raw.includes("arch")) return { id: "arch", label: "Arch", tone: "teal" };
  if (raw.includes("suse") || raw.includes("sles")) return { id: "suse", label: "openSUSE", tone: "green" };
  if (raw.includes("kali")) return { id: "kali", label: "Kali", tone: "indigo" };
  if (raw.includes("darwin") || raw.includes("macos") || raw.includes("mac os")) return { id: "darwin", label: "macOS", tone: "neutral" };
  if (raw.includes("freebsd") || raw.includes("bsd")) return { id: "bsd", label: "BSD", tone: "red" };
  return { id: "linux", label: "Linux", tone: "blue" };
}

function toneColor(tone: DistroTone): string {
  switch (tone) {
    case "orange":
      return "var(--chart-orange)";
    case "red":
      return "var(--chart-red)";
    case "green":
      return "var(--chart-green)";
    case "teal":
      return "var(--chart-teal)";
    case "indigo":
      return "var(--chart-indigo)";
    case "blue":
      return "var(--chart-blue)";
    default:
      return "var(--color-text)";
  }
}

export function DistroBadge({
  distroId,
  osText,
  dotTone,
  compact = false,
}: {
  distroId?: string;
  osText?: string;
  dotTone?: BadgeTone;
  compact?: boolean;
}) {
  const spec = detectDistroSpec(distroId, osText);
  const ink = toneColor(spec.tone);
  const glyphSize = compact ? 15 : 19;

  return (
    <span
      className="icon-tile distro-badge-tile"
      data-compact={compact ? "true" : undefined}
      style={{
        color: ink,
        background: `color-mix(in srgb, ${ink} 11%, var(--color-panel))`,
        borderColor: `color-mix(in srgb, ${ink} 22%, var(--mat-border-hairline))`,
      }}
      title={osText || spec.label}
      aria-hidden="true"
    >
      <svg width={glyphSize} height={glyphSize} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        {spec.id === "ubuntu" ? (
          <>
            <circle cx="12" cy="12" r="5.3" />
            <circle cx="5.2" cy="12" r="1.7" fill="currentColor" stroke="none" />
            <circle cx="15.4" cy="6.1" r="1.7" fill="currentColor" stroke="none" />
            <circle cx="15.4" cy="17.9" r="1.7" fill="currentColor" stroke="none" />
          </>
        ) : spec.id === "debian" ? (
          <path d="M14.5 9.8c1.6 1.5 1.3 4.2-.7 5.2-2.6 1.3-5.8-.5-6.2-3.5-.5-3.8 2.8-6.8 6.6-6.2 4.3.7 6.8 5.2 5.4 9.3-1.2 3.5-4.8 5.4-8.3 4.8" />
        ) : spec.id === "alpine" ? (
          <>
            <path d="M3.5 17.5 9.8 7l4.1 6.8" />
            <path d="m11.8 13.8 3.4-4.8 5.3 8.5H3.5" />
          </>
        ) : spec.id === "arch" ? (
          <path d="M12 4.2 5 19.5c2.4-1.3 4.5-2 7-2s4.6.7 7 2L12 4.2Z" />
        ) : spec.id === "rocky" || spec.id === "alma" ? (
          <>
            <polygon points="12 3.8 19.5 8.1 19.5 15.9 12 20.2 4.5 15.9 4.5 8.1 12 3.8" />
            <path d="m7.5 14.5 4.2-4.2 3.8 3.8" />
          </>
        ) : spec.id === "centos" || spec.id === "fedora" ? (
          <>
            <circle cx="12" cy="12" r="7.5" />
            <path d="M9.5 15.5v-5a2.5 2.5 0 0 1 5 0M8 12.5h5.5" />
          </>
        ) : spec.id === "darwin" ? (
          <>
            <rect x="4" y="5" width="16" height="11.5" rx="2.2" />
            <path d="M9 19.5h6M12 16.5v3" />
          </>
        ) : (
          <>
            <rect x="4" y="4.5" width="16" height="6.2" rx="1.8" />
            <rect x="4" y="13.3" width="16" height="6.2" rx="1.8" />
            <circle cx="7.6" cy="7.6" r="1" fill="currentColor" stroke="none" />
            <circle cx="7.6" cy="16.4" r="1" fill="currentColor" stroke="none" />
            <path d="M11.8 7.6h4.8M11.8 16.4h4.8" />
          </>
        )}
      </svg>
      {dotTone ? <span className="app-tile-dot" data-tone={dotTone} /> : null}
    </span>
  );
}
