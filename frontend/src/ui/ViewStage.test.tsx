/* @vitest-environment jsdom */
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ViewStage } from "./primitives";

function Draft() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(count + 1)}>{count}</button>;
}

it("retains a draft, isolates the outgoing page, and honors reduced motion", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (key: string) => act(() => root.render(<ViewStage activeKey={key}><Draft /></ViewStage>));
  const active = () => host.querySelector('[data-view-stage="active"] button') as HTMLButtonElement;
  try {
    await render("first");
    await act(() => active().click());
    await render("second");
    expect(host.querySelector('[data-view-stage="exit"]')?.hasAttribute("inert")).toBe(true);
    expect(active().textContent).toBe("0");
    await render("third");
    expect(host.querySelectorAll('[data-view-stage="exit"]')).toHaveLength(1);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    await render("first");
    expect(active().textContent).toBe("1");
    expect(host.querySelector('[data-view-stage="exit"]')).toBeNull();
  } finally {
    await act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
