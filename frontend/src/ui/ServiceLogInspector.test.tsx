/* @vitest-environment jsdom */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  subscribe: vi.fn(),
  unsubscribe: vi.fn(async (_key: string) => {}),
}));
vi.mock("../api/client", () => ({
  berthApi: { subscribeServiceLog: api.subscribe, unsubscribeServiceLog: api.unsubscribe },
  classifyError: vi.fn(),
  onDesktopEvent: () => () => {},
  detectClientPlatform: () => "windows",
}));
import { ServiceLogInspector } from "./ServiceLogInspector";

it("isolates concurrent subscribers and cleans up an unfinished subscription", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let finish!: (lines: string[]) => void;
  api.subscribe.mockImplementationOnce(() => new Promise<string[]>((resolve) => { finish = resolve; }));
  api.subscribe.mockResolvedValueOnce(["ready"]);
  const first = document.createElement("div");
  const second = document.createElement("div");
  document.body.append(first, second);
  const firstRoot = createRoot(first);
  const secondRoot = createRoot(second);
  const view = <ServiceLogInspector services={[]} target={{ project_id: "p", name: "svc" }} visible onSelect={() => {}} onClose={() => {}} />;
  try {
    await act(async () => { firstRoot.render(view); secondRoot.render(view); });
    const firstKey = api.subscribe.mock.calls[0][0];
    const secondKey = api.subscribe.mock.calls[1][0];
    expect(firstKey).not.toBe(secondKey);
    await act(async () => firstRoot.unmount());
    expect(api.unsubscribe).toHaveBeenCalledWith(firstKey);
    expect(api.unsubscribe).not.toHaveBeenCalledWith(secondKey);
    await act(async () => finish(["late"]));
    expect(api.unsubscribe.mock.calls.filter(([key]) => key === firstKey)).toHaveLength(2);
    expect(api.unsubscribe).not.toHaveBeenCalledWith(secondKey);
  } finally {
    await act(async () => secondRoot.unmount());
    first.remove();
    second.remove();
    vi.unstubAllGlobals();
  }
});
