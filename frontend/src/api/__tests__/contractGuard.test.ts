/* @vitest-environment node */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { loadDesktopContract } from "../../test/contractLoader";
import { createStrictDesktopMock } from "../../test/strictBridgeMock";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SRC_DIR = path.join(ROOT_DIR, "src");

function collectFiles(dir: string, predicate: (filePath: string) => boolean): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, predicate));
    } else if (predicate(full)) {
      out.push(full);
    }
  }
  return out;
}

function getCallDesktopCalls(filePath: string): Array<{ method: string; argCount: number; args: string[]; line: number }> {
  const sourceText = fs.readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const calls: Array<{ method: string; argCount: number; args: string[]; line: number }> = [];

  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "callDesktop" &&
      node.arguments.length >= 1
    ) {
      const first = node.arguments[0];
      if (ts.isStringLiteralLike(first)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        calls.push({
          method: first.text,
          argCount: node.arguments.length - 1,
          args: node.arguments.slice(1).map((a) => a.getText(sf)),
          line: line + 1,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return calls;
}

function extractInterfaceFields(filePath: string, interfaceName: string): Set<string> {
  const sourceText = fs.readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const fields = new Set<string>();

  const visit = (node: ts.Node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (ts.isPropertySignature(member) && member.name) {
          if (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name)) {
            fields.add(member.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return fields;
}

type TargetPlatform = "windows" | "darwin";
const TARGET_PLATFORMS: readonly TargetPlatform[] = ["windows", "darwin"];

type ManifestMethod = ReturnType<typeof loadDesktopContract>["methods"][number] & {
  platforms?: string[];
};

function isMethodActiveOnPlatform(method: ManifestMethod, platform: TargetPlatform): boolean {
  if (Array.isArray(method.platforms)) {
    return method.platforms.includes(platform);
  }
  const normalizedFile = method.file.replace(/\\/g, "/");
  if (normalizedFile.endsWith("_windows.go") && platform !== "windows") return false;
  if (normalizedFile.endsWith("_darwin.go") && platform !== "darwin") return false;
  if (normalizedFile.endsWith("_unix.go") && platform === "windows") return false;
  if (normalizedFile.endsWith("_other.go")) return false;
  const tags = (method.build_tags ?? "").trim();
  if (!tags) return true;
  if (tags.includes("berth_sandbox") && !tags.includes("!berth_sandbox")) return false;
  if (tags.includes("!windows") && platform === "windows") return false;
  if (tags.includes("!darwin") && platform === "darwin") return false;
  if (/\bwindows\b/.test(tags) && !/\b!windows\b/.test(tags) && platform !== "windows") return false;
  if (/\bdarwin\b/.test(tags) && !/\b!darwin\b/.test(tags) && platform !== "darwin") return false;
  return true;
}

function collectApiFiles(): string[] {
  const apiDir = path.join(SRC_DIR, "api");
  return collectFiles(
    apiDir,
    (p) =>
      p.endsWith(".ts") &&
      !p.endsWith(".test.ts") &&
      !p.endsWith(".gen.ts") &&
      !p.includes(`${path.sep}__tests__${path.sep}`),
  );
}

describe("Go desktop.Service 与前端 client/types/test mocks 契约守卫", () => {
  it("src/api 下所有非测试/非生成模块中的 callDesktop 调用在 Windows 与 macOS (darwin) 平台均存在且入参数量完全匹配", () => {
    const manifest = loadDesktopContract();
    const methods = manifest.methods as ManifestMethod[];

    const targets = collectApiFiles();

    const errors: string[] = [];
    let callCount = 0;

    for (const filePath of targets) {
      const rel = path.relative(ROOT_DIR, filePath);
      const calls = getCallDesktopCalls(filePath);
      callCount += calls.length;

      for (const platform of TARGET_PLATFORMS) {
        const byName = new Map<string, ManifestMethod[]>();
        for (const m of methods) {
          if (!isMethodActiveOnPlatform(m, platform)) continue;
          const list = byName.get(m.name) ?? [];
          list.push(m);
          byName.set(m.name, list);
        }

        for (const call of calls) {
          const defs = byName.get(call.method);
          if (!defs || defs.length === 0) {
            errors.push(`[${platform}] ${rel}:${call.line} 调用了后端在 ${platform} 平台不存在的 RPC 方法: ${call.method}`);
            continue;
          }
          if (!defs.some((d) => d.param_count === call.argCount)) {
            const expected = defs.map((d) => `${d.param_count}(${d.file})`).join(" | ");
            errors.push(
              `[${platform}] ${rel}:${call.line} 调用 ${call.method} 传参 ${call.argCount} 个，但 ${platform} 平台后端定义允许 [${expected}]`,
            );
          }
        }
      }
    }

    expect(callCount).toBeGreaterThan(80);
    expect(errors).toEqual([]);
  });

  it("非测试源码不得绕过 transport.ts 直接访问 __berthBridgeCall 或 wails.Call", () => {
    const prodFiles = collectFiles(
      SRC_DIR,
      (p) => (p.endsWith(".ts") || p.endsWith(".tsx")) && !p.includes(".test.") && !p.includes(`${path.sep}test${path.sep}`),
    );
    const violations: string[] = [];
    for (const filePath of prodFiles) {
      const rel = path.relative(ROOT_DIR, filePath).replace(/\\/g, "/");
      if (rel === "src/api/transport.ts" || rel.endsWith(".d.ts")) continue;
      const content = fs.readFileSync(filePath, "utf8");
      if (content.includes("__berthBridgeCall") || content.includes("wails?.Call") || content.includes("wails.Call")) {
        violations.push(rel);
      }
    }
    expect(violations).toEqual([]);
  });

  it("关键 DTO 结构体字段名在 Go JSON Tag 与 types.ts 之间对齐", () => {
    const manifest = loadDesktopContract();
    const typesPath = path.join(SRC_DIR, "api/types.ts");
    const findStruct = (suffix: string) =>
      Object.values(manifest.structs).find((s) => s.id.endsWith(suffix));

    const remoteContainerGo = findStruct(".RemoteContainerItem");
    expect(remoteContainerGo).toBeDefined();
    const goRemoteContainerFields = new Set(remoteContainerGo!.fields.map((f) => f.json_name));
    const tsRemoteContainerFields = extractInterfaceFields(typesPath, "SSHRemoteContainerItem");
    expect(goRemoteContainerFields.has("stack")).toBe(true);
    expect(goRemoteContainerFields.has("stack_name")).toBe(false);
    expect(tsRemoteContainerFields.has("stack")).toBe(true);
    expect(tsRemoteContainerFields.has("stack_name")).toBe(false);

    const pairs: Array<[string, string, string[]]> = [
      [".PoolStats", "SSHPoolStats", ["active_connections", "max_connections", "active_channels", "prod_approved", "approval_remain_sec", "approved_hosts"]],
      [".GitBranchInfo", "GitBranchInfo", ["name", "is_current", "is_remote", "upstream", "track"]],
      [".GitStashEntry", "GitStashEntry", ["ref", "branch", "message", "timestamp"]],
      [".WorktreeInfo", "WorktreeInfo", ["path", "slug", "branch", "is_main", "managed", "slot", "port_offset", "dirty_count", "unpushed_count"]],
      [".TraceSpanView", "TraceSpanView", ["trace_id", "span_id", "name", "duration_ms", "status"]],
      [".ProjectServiceForm", "ProjectServiceForm", ["project_id", "service_name", "effective", "managed_overrides", "has_lower_layer"]],
    ];

    for (const [goSuffix, tsName, requiredFields] of pairs) {
      const goStruct = findStruct(goSuffix);
      expect(goStruct, `Missing Go struct ${goSuffix}`).toBeDefined();
      const goFields = new Set(goStruct!.fields.map((f) => f.json_name));
      const tsFields = extractInterfaceFields(typesPath, tsName);
      for (const field of requiredFields) {
        expect(goFields.has(field), `${goSuffix} Go struct 缺少 JSON 字段 ${field}`).toBe(true);
        expect(tsFields.has(field), `${tsName} TS 接口缺少字段 ${field}`).toBe(true);
      }
    }
  });

  it("现有前端测试文件中的桥接桩不得虚构后端不存在的 RPC 方法名", () => {
    const manifest = loadDesktopContract();
    const validMethods = new Set(manifest.methods.map((m) => m.name));
    const testFiles = collectFiles(
      SRC_DIR,
      (p) => (p.endsWith(".test.ts") || p.endsWith(".test.tsx")) && !p.endsWith("contractGuard.test.ts"),
    );
    const badMocks: string[] = [];

    for (const filePath of testFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      if (!content.includes("__berthBridgeCall") && !content.includes("createStrictDesktopMock")) continue;
      const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
      const rel = path.relative(ROOT_DIR, filePath);

      const visit = (node: ts.Node) => {
        if (ts.isCaseClause(node) && ts.isStringLiteralLike(node.expression)) {
          const val = node.expression.text;
          if (/^(Get|List|Set|Start|Stop|Restart|Save|Open|Check|Sample|Inspect|Control|Apply|Cancel|Resolve|Run|Create|Remove|Delete|Stage|Unstage|Discard|Commit|Checkout|Stash|Detach|Prune|Probe|Deploy|Revoke|Grant|Import|Read|Write|Upload|Download|Rename|Mkdir|Chmod|Search|Trust|Finalize|Revert|Suggest|Tune|Kill|Pin|Consume|Show|Toggle|Notify|Clear|Reset|Reload)[A-Z]/.test(val)) {
            if (!validMethods.has(val)) {
              const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
              badMocks.push(`${rel}:${line + 1} switch/case "${val}"`);
            }
          }
        }
        if (
          ts.isBinaryExpression(node) &&
          (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken)
        ) {
          const checkSide = (side: ts.Expression, other: ts.Expression) => {
            if (ts.isStringLiteralLike(side) && ts.isIdentifier(other) && other.text === "method") {
              const val = side.text;
              if (!validMethods.has(val)) {
                const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
                badMocks.push(`${rel}:${line + 1} method === "${val}"`);
              }
            }
          };
          checkSide(node.left, node.right);
          checkSide(node.right, node.left);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(badMocks).toEqual([]);
  });

  it("所有测试文件不得绕过 createStrictDesktopMock 直接挂载自建 __berthBridgeCall 桩", () => {
    const testFiles = collectFiles(
      SRC_DIR,
      (p) => (p.endsWith(".test.ts") || p.endsWith(".test.tsx")) && !p.endsWith("contractGuard.test.ts"),
    );
    const violations: string[] = [];

    for (const filePath of testFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
      const rel = path.relative(ROOT_DIR, filePath).replace(/\\/g, "/");

      let importsStrictMock = false;
      const strictMockVars = new Set<string>();
      const destructuredCallVars = new Set<string>();
      let mentionsBridgeCall = false;

      const isCreateStrictMockCall = (expr: ts.Expression): boolean =>
        ts.isCallExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        expr.expression.text === "createStrictDesktopMock";

      const isBridgeCallTarget = (lhs: ts.Expression): boolean => {
        if (ts.isIdentifier(lhs) && lhs.text === "__berthBridgeCall") return true;
        if (ts.isPropertyAccessExpression(lhs) && lhs.name.text === "__berthBridgeCall") return true;
        if (
          ts.isElementAccessExpression(lhs) &&
          ts.isStringLiteralLike(lhs.argumentExpression) &&
          lhs.argumentExpression.text === "__berthBridgeCall"
        ) {
          return true;
        }
        return false;
      };

      const visitCollect = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
          for (const spec of node.importClause.namedBindings.elements) {
            if ((spec.propertyName?.text ?? spec.name.text) === "createStrictDesktopMock") {
              importsStrictMock = true;
            }
          }
        }
        if (ts.isVariableDeclaration(node) && node.initializer && isCreateStrictMockCall(node.initializer)) {
          if (ts.isIdentifier(node.name)) {
            strictMockVars.add(node.name.text);
          } else if (ts.isObjectBindingPattern(node.name)) {
            for (const el of node.name.elements) {
              const prop = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : undefined;
              if ((prop === "call" || (!el.propertyName && ts.isIdentifier(el.name) && el.name.text === "call")) && ts.isIdentifier(el.name)) {
                destructuredCallVars.add(el.name.text);
              }
            }
          }
        }
        if (ts.isStringLiteralLike(node) && node.text === "__berthBridgeCall") {
          mentionsBridgeCall = true;
        }
        if (ts.isIdentifier(node) && node.text === "__berthBridgeCall") {
          mentionsBridgeCall = true;
        }
        ts.forEachChild(node, visitCollect);
      };
      visitCollect(sf);

      const visitValidate = (node: ts.Node) => {
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          isBridgeCallTarget(node.left)
        ) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          violations.push(`${rel}:${line + 1} 禁止直接赋值给 __berthBridgeCall，请改用 createStrictDesktopMock + vi.stubGlobal`);
        }

        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          // Catch Object.defineProperty(..., "__berthBridgeCall", ...)
          if (
            ts.isPropertyAccessExpression(callee) &&
            ts.isIdentifier(callee.expression) &&
            callee.expression.text === "Object" &&
            callee.name.text === "defineProperty" &&
            node.arguments.length >= 2 &&
            ts.isStringLiteralLike(node.arguments[1]) &&
            node.arguments[1].text === "__berthBridgeCall"
          ) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            violations.push(`${rel}:${line + 1} 禁止用 Object.defineProperty 定义 __berthBridgeCall`);
          }

          // Check vi.stubGlobal("__berthBridgeCall", handler)
          const isStubGlobal =
            (ts.isPropertyAccessExpression(callee) &&
              ts.isIdentifier(callee.expression) &&
              callee.expression.text === "vi" &&
              callee.name.text === "stubGlobal") ||
            (ts.isIdentifier(callee) && callee.text === "stubGlobal");

          if (
            isStubGlobal &&
            node.arguments.length >= 2 &&
            ts.isStringLiteralLike(node.arguments[0]) &&
            node.arguments[0].text === "__berthBridgeCall"
          ) {
            const arg = node.arguments[1];
            const validMemberCall =
              ts.isPropertyAccessExpression(arg) &&
              ts.isIdentifier(arg.expression) &&
              strictMockVars.has(arg.expression.text) &&
              arg.name.text === "call";
            const validDestructured = ts.isIdentifier(arg) && destructuredCallVars.has(arg.text);
            if (!importsStrictMock || (!validMemberCall && !validDestructured)) {
              const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
              violations.push(`${rel}:${line + 1} vi.stubGlobal("__berthBridgeCall", ...) 必须传入 createStrictDesktopMock().call`);
            }
          }
        }
        ts.forEachChild(node, visitValidate);
      };
      visitValidate(sf);

      if (mentionsBridgeCall && (!importsStrictMock || (strictMockVars.size === 0 && destructuredCallVars.size === 0))) {
        violations.push(`${rel} 引用了 __berthBridgeCall 但未使用 createStrictDesktopMock`);
      }
    }

    expect(violations).toEqual([]);
  });

  it("createStrictDesktopMock 对未知方法名、错位/错数入参及未桩入调用均严格报错，正确调用放行", async () => {
    expect(() =>
      createStrictDesktopMock({
        handlers: {
          NotARealBackendRPCMethod: () => null,
        },
      }),
    ).toThrow(/不存在的方法名/);

    const mock = createStrictDesktopMock({
      handlers: {
        GetMonitorThresholds: () => ({ cpu_warn_pct: 80 }),
        SaveStatusLayout: ([cfg]) => cfg,
      },
    });

    await expect(mock.call("NotARealBackendRPCMethod", [])).rejects.toThrow(/不存在的 RPC 方法/);
    await expect(mock.call("SaveStatusLayout", [])).rejects.toThrow(/入参数量不匹配/);
    await expect(mock.call("SaveStatusLayout", [{}, "extra"])).rejects.toThrow(/入参数量不匹配/);
    await expect(mock.call("GetMonitorThresholds", ["unexpected"])).rejects.toThrow(/入参数量不匹配/);
    await expect(mock.call("GetStatusLayout", [])).rejects.toThrow(/未在测试 handlers 中显式桩入/);

    await expect(mock.call("GetMonitorThresholds", [])).resolves.toEqual({ cpu_warn_pct: 80 });
    await expect(mock.call("SaveStatusLayout", [{ version: 3 }])).resolves.toEqual({ version: 3 });
  });

  it("关键多参数桥接调用在 client.ts 与 Go Service 定义间的参数位置顺序完全一致（防同类型位置错位）", async () => {
    const manifest = loadDesktopContract();
    const methodsByName = new Map<string, ManifestMethod[]>();
    for (const m of manifest.methods as ManifestMethod[]) {
      const list = methodsByName.get(m.name) ?? [];
      list.push(m);
      methodsByName.set(m.name, list);
    }

    const clientCalls = collectApiFiles().flatMap(getCallDesktopCalls);
    const positionalContracts: Array<{ method: string; expectedParams: string[] }> = [
      { method: "KillSSHRemoteProcess", expectedParams: ["hostID", "pid", "signal", "expectedStartID", "expectedComm", "confirmed"] },
      { method: "ApplySSHFirewallRule", expectedParams: ["hostID", "op", "portSpec", "proto", "sourceIP", "ruleNum", "expectedAction", "expectedRawRule", "confirmed"] },
      { method: "MutateSSHRemoteCronJob", expectedParams: ["hostID", "op", "index", "schedule", "command", "confirmed"] },
      { method: "RestoreSSHBackupSnapshot", expectedParams: ["policyID", "snapshotID", "targetHostID", "confirmed"] },
      { method: "WriteSSHRemoteFile", expectedParams: ["hostID", "remotePath", "content", "backup", "confirmed"] },
      { method: "UploadSSHFileDirect", expectedParams: ["hostID", "localPath", "remotePath", "backup", "confirmed"] },
      { method: "DownloadSSHFileDirect", expectedParams: ["hostID", "remotePath", "localPath", "confirmed"] },
      { method: "PushAndRunSSHScript", expectedParams: ["hostID", "localPath", "remoteDest", "postCommand", "confirmed"] },
      { method: "RenameSSHRemote", expectedParams: ["hostID", "oldPath", "newPath", "confirmed"] },
      { method: "RemoveProjectWorktree", expectedParams: ["projectIDOrDir", "worktreePath", "deleteBranch", "force", "confirmed"] },
      { method: "CheckoutGitBranch", expectedParams: ["projectDir", "branch", "create", "startPoint", "confirmed"] },
      { method: "ApplyGitStash", expectedParams: ["projectDir", "ref", "op", "confirmed"] },
      { method: "GrantSSHSessionApprovalScoped", expectedParams: ["minutes", "scope", "confirmed"] },
      { method: "InspectFileLocks", expectedParams: ["targetPath", "includeOSProbe", "timeoutMs"] },
      { method: "UnlockFileHolders", expectedParams: ["targetPath", "holders", "confirmed"] },
      { method: "StartFastSpaceScan", expectedParams: ["root", "maxDepth", "topN", "skipCloud"] },
      { method: "ExecuteWorktreeReap", expectedParams: ["target", "planDigest", "confirm"] },
      { method: "StartWorktreeSpotlight", expectedParams: ["target", "listenAddr", "spotlightTarget"] },
      { method: "CleanupOrphanWorktreeLease", expectedParams: ["target", "worktreePath", "process", "confirm"] },
      { method: "DestroyWorktreeStateForks", expectedParams: ["operationID", "postgresURL", "confirm"] },
    ];

    for (const spec of positionalContracts) {
      const defs = methodsByName.get(spec.method) ?? [];
      expect(defs.length, `Go method ${spec.method} not found`).toBeGreaterThan(0);
      for (const def of defs) {
        expect(def.params.map((p) => p.name)).toEqual(spec.expectedParams);
      }

      const matchedCalls = clientCalls.filter((c) => c.method === spec.method);
      expect(matchedCalls.length, `client.ts call to ${spec.method} not found`).toBeGreaterThan(0);
      for (const call of matchedCalls) {
        expect(call.args.length).toBe(spec.expectedParams.length);
        for (let i = 0; i < spec.expectedParams.length; i += 1) {
          const argExpr = call.args[i].trim();
          const expectedName = spec.expectedParams[i];
          if (expectedName === "confirmed" && argExpr === "true") continue;
          expect(argExpr, `${spec.method} param[${i}] expected ${expectedName}, got ${argExpr}`).toBe(expectedName);
        }
      }
    }

    // 实调关键客户端封装函数，传入逐位区分的哨兵值，验证 __berthBridgeCall 接收的精确位置索引
    const dispatched: Array<{ method: string; args: unknown[] }> = [];
    const mock = createStrictDesktopMock({
      handlers: {
        KillSSHRemoteProcess: (args) => {
          dispatched.push({ method: "KillSSHRemoteProcess", args: [...args] });
          return {};
        },
        ApplySSHFirewallRule: (args) => {
          dispatched.push({ method: "ApplySSHFirewallRule", args: [...args] });
          return {};
        },
        RestoreSSHBackupSnapshot: (args) => {
          dispatched.push({ method: "RestoreSSHBackupSnapshot", args: [...args] });
          return {};
        },
        UploadSSHFileDirect: (args) => {
          dispatched.push({ method: "UploadSSHFileDirect", args: [...args] });
          return {};
        },
        DownloadSSHFileDirect: (args) => {
          dispatched.push({ method: "DownloadSSHFileDirect", args: [...args] });
          return {};
        },
      },
    });
    const g = globalThis as Record<string, unknown>;
    const hadWindow = Object.prototype.hasOwnProperty.call(g, "window");
    const origWindow = g.window;
    if (!hadWindow) {
      g.window = g;
    }
    const bridgeTarget = (g.window as Record<string, unknown>) ?? g;
    const hadLocation = Object.prototype.hasOwnProperty.call(bridgeTarget, "location");
    const origLocation = bridgeTarget.location;
    if (!hadLocation || !bridgeTarget.location) {
      bridgeTarget.location = { search: "" };
    }
    vi.stubGlobal("__berthBridgeCall", mock.call);
    try {
      const { berthApi } = await import("../client");
      await berthApi.killSSHRemoteProcess("h-sentinel", 43210, "KILL", "start-999", "node-worker", true);
      expect(dispatched[0]).toEqual({
        method: "KillSSHRemoteProcess",
        args: ["h-sentinel", 43210, "KILL", "start-999", "node-worker", true],
      });

      await berthApi.applySSHFirewallRule("h-fw", "delete", "8443", "udp", "10.0.0.1", 7, "DENY", "8443/udp DENY IN", true);
      expect(dispatched[1]).toEqual({
        method: "ApplySSHFirewallRule",
        args: ["h-fw", "delete", "8443", "udp", "10.0.0.1", 7, "DENY", "8443/udp DENY IN", true],
      });

      await berthApi.restoreSSHBackupSnapshot("pol-1", "snap-2", "dst-host", true);
      expect(dispatched[2]).toEqual({
        method: "RestoreSSHBackupSnapshot",
        args: ["pol-1", "snap-2", "dst-host", true],
      });

      await berthApi.uploadSSHFileDirect("h-up", "/local/a.conf", "/remote/b.conf", false, true);
      expect(dispatched[3]).toEqual({
        method: "UploadSSHFileDirect",
        args: ["h-up", "/local/a.conf", "/remote/b.conf", false, true],
      });

      await berthApi.downloadSSHFileDirect("h-dl", "/remote/src.tgz", "/local/dst.tgz", true);
      expect(dispatched[4]).toEqual({
        method: "DownloadSSHFileDirect",
        args: ["h-dl", "/remote/src.tgz", "/local/dst.tgz", true],
      });
    } finally {
      vi.unstubAllGlobals();
      if (hadLocation) {
        bridgeTarget.location = origLocation;
      } else {
        delete bridgeTarget.location;
      }
      if (hadWindow) {
        g.window = origWindow;
      } else {
        delete g.window;
      }
    }
  });

  it("按领域拆分后的 API 模块无重复键且完整聚合到 berthApi 与 actionApi", async () => {
    const { berthApi, actionApi, systemApi, runtimeApi, spaceApi, projectsApi, hostsApi } = await import("../client");
    const groups = [systemApi, runtimeApi, spaceApi, projectsApi, hostsApi];
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const group of groups) {
      for (const key of Object.keys(group)) {
        if (seen.has(key)) duplicates.push(key);
        seen.add(key);
      }
    }
    expect(duplicates).toEqual([]);
    expect(Object.keys(berthApi).length).toBe(seen.size);
    expect(seen.size).toBe(295);
    expect(Object.keys(actionApi).length).toBe(16);
  });
});
