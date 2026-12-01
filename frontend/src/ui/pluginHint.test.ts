import { describe, expect, it } from "vitest";
import type { ExtPluginView, PluginState } from "../api/types";
import { resolvePluginCapability } from "../state/BerthStore";
import { pluginHintCopy } from "./PluginHint";

const ext = (patch: Partial<ExtPluginView>): ExtPluginView =>
  ({
    id: "lazydocker",
    name: "Lazydocker",
    publisher: "",
    summary: "",
    category: "docker",
    license: "",
    permissions: [],
    actions: [],
    tools: [],
    official_seed: true,
    installed: true,
    enabled: true,
    portable_available: false,
    ready: true,
    ...patch,
  }) as ExtPluginView;

const builtin = (patch: Partial<PluginState>): PluginState =>
  ({
    id: "sensors-lhm",
    name: "硬件温度与风扇",
    description: "",
    installed: true,
    enabled: true,
    status: "active",
    settings: [],
    config: {},
    ...patch,
  }) as PluginState;

describe("插件能力判断与 PluginHint 文案", () => {
  it("外部插件按 未安装 / 未启用或未就绪 / 就绪 / 目录里没有 四态判断", () => {
    expect(resolvePluginCapability([ext({ installed: false })], null, "lazydocker").state).toBe("not_installed");
    expect(resolvePluginCapability([ext({ enabled: false })], null, "lazydocker").state).toBe("disabled");
    expect(resolvePluginCapability([ext({ ready: false })], null, "lazydocker").state).toBe("disabled");
    expect(resolvePluginCapability([ext({})], null, "lazydocker").state).toBe("ready");
    expect(resolvePluginCapability([ext({})], [], "missing").state).toBe("unsupported");
    // 目录尚未读到：不下“没有提供”的结论，也不渲染提示
    expect(resolvePluginCapability(undefined, undefined, "lazydocker").state).toBe("unknown");
    expect(resolvePluginCapability([ext({})], null, "missing").state).toBe("unknown");
    expect(resolvePluginCapability(undefined, [], "lazydocker").state).toBe("unknown");
    expect(pluginHintCopy("unknown", "Lazydocker", "容器看板")).toBeNull();
  });

  it("内置插件（传感器）覆盖 就绪 / 未启用 / 异常 / 本平台不支持", () => {
    expect(resolvePluginCapability([], [builtin({})], "sensors-lhm").state).toBe("ready");
    expect(resolvePluginCapability([], [builtin({ enabled: false, status: "off" })], "sensors-lhm").state).toBe("disabled");
    expect(resolvePluginCapability([], [builtin({ status: "failed" })], "sensors-lhm").state).toBe("disabled");
    expect(resolvePluginCapability([], [builtin({ status: "unsupported" })], "sensors-lhm").state).toBe("unsupported");
    expect(resolvePluginCapability([], [builtin({})], "sensors-lhm").name).toBe("硬件温度与风扇");
  });

  it("未安装、未启用两种状态给出直白文案和对应动作，就绪不渲染", () => {
    const notInstalled = pluginHintCopy("not_installed", "Lazydocker", "容器看板");
    expect(notInstalled?.summary).toContain("需要先安装「Lazydocker」");
    expect(notInstalled?.actionLabel).toBe("去安装");
    const disabled = pluginHintCopy("disabled", "Lazydocker", "容器看板");
    expect(disabled?.summary).toContain("未启用");
    expect(disabled?.actionLabel).toBe("去启用");
    expect(pluginHintCopy("unsupported", "Lazydocker", "容器看板")?.actionLabel).toBeUndefined();
    expect(pluginHintCopy("ready", "Lazydocker", "容器看板")).toBeNull();
  });
});
