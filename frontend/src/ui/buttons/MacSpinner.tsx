const MAC_SPINNER_PETALS = Array.from({ length: 12 }, (_, idx) => ({
  angle: idx * 30,
  opacity: Number((0.14 + (idx / 11) * 0.86).toFixed(2)),
}));

/** macOS 原生 12 瓣放射状菊花加载指示器（NSProgressIndicator 风格）。 */
export function MacSpinner({ className }: { className?: string }) {
  return (
    <svg
      className={["ui-mac-spinner", className].filter(Boolean).join(" ")}
      viewBox="0 0 18 18"
      aria-hidden="true"
    >
      {MAC_SPINNER_PETALS.map((petal) => (
        <line
          key={petal.angle}
          x1="9"
          y1="2.2"
          x2="9"
          y2="5.4"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          opacity={petal.opacity}
          transform={`rotate(${petal.angle} 9 9)`}
        />
      ))}
    </svg>
  );
}
