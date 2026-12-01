/* @vitest-environment jsdom */
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NavRail, type NavSubItem, type WorkspaceKey } from "./primitives";

describe("左侧导航栏子菜单独立展开收起与焦点隔离", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(29);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
  });

  it("点击独立 chevron 仅展开或收起子菜单而不切换当前工作区，折叠态子项不可被 Tab 聚焦", async () => {
    const onSelectWorkspace = vi.fn();

    function Harness() {
      const [activeWs, setActiveWs] = useState<WorkspaceKey>("overview");
      const [hostsTab, setHostsTab] = useState("vault");
      const subItems: Partial<Record<WorkspaceKey, NavSubItem[]>> = {
        hosts: [
          {
            key: "vault",
            label: "主机库",
            badge: 3,
            active: activeWs === "hosts" && hostsTab === "vault",
            onSelect: () => {
              setActiveWs("hosts");
              setHostsTab("vault");
            },
          },
          {
            key: "sftp",
            label: "双栏 SFTP",
            active: activeWs === "hosts" && hostsTab === "sftp",
            onSelect: () => {
              setActiveWs("hosts");
              setHostsTab("sftp");
            },
          },
        ],
      };

      return (
        <NavRail
          active={activeWs}
          subItemsByWorkspace={subItems}
          summary={null}
          pluginCount={2}
          onSelect={(ws) => {
            onSelectWorkspace(ws);
            setActiveWs(ws);
          }}
        />
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    // 初始停留在「概览」，远程主机子菜单折叠且对键盘焦点隔离
    const expandBtn = host.querySelector<HTMLButtonElement>('button[aria-label="展开远程主机子菜单"]');
    expect(expandBtn).toBeTruthy();
    expect(expandBtn?.getAttribute("aria-expanded")).toBe("false");

    const collapseWrap = host.querySelector<HTMLElement>(".nav-sub-collapse")!;
    expect(collapseWrap.getAttribute("aria-hidden")).toBe("true");
    const subButtons = Array.from(collapseWrap.querySelectorAll<HTMLButtonElement>(".nav-sub-item"));
    expect(subButtons.every((b) => b.tabIndex === -1)).toBe(true);

    // 点击 chevron 展开远程主机子菜单，不得触发父工作区跳转
    await act(async () => {
      expandBtn!.click();
    });
    expect(onSelectWorkspace).not.toHaveBeenCalled();
    const collapseBtn = host.querySelector<HTMLButtonElement>('button[aria-label="收起远程主机子菜单"]');
    expect(collapseBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(collapseWrap.getAttribute("aria-hidden")).toBe("false");
    expect(subButtons.every((b) => b.tabIndex === 0)).toBe(true);

    // 点击子项「双栏 SFTP」后，活动胶囊设置 data-sub="true" 缩进避让竖向树干线
    const sftpBtn = subButtons.find((b) => b.textContent?.includes("双栏 SFTP"))!;
    await act(async () => {
      sftpBtn.click();
    });
    const activePill = host.querySelector<HTMLElement>(".nav-active-pill");
    expect(activePill?.getAttribute("data-sub")).toBe("true");

    // 在当前已激活工作区上点击收起按钮，能够顺利折叠子菜单且不会因重走父按钮导致重新展开
    const collapseAgainBtn = host.querySelector<HTMLButtonElement>('button[aria-label="收起远程主机子菜单"]')!;
    await act(async () => {
      collapseAgainBtn.click();
    });
    expect(collapseWrap.getAttribute("data-open")).toBe("false");
    expect(collapseWrap.getAttribute("aria-hidden")).toBe("true");
  });
});
