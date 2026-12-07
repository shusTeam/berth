import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = path.resolve(frontendDir, "..");

let outFile = "";

export async function setup(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "berth-contract-"));
  outFile = path.join(dir, "desktop-contract.json");
  execFileSync("go", ["run", "./scripts/dump_desktop_contract.go", "-out", outFile], {
    cwd: repoRoot,
    env: { ...process.env, GOTOOLCHAIN: process.env.GOTOOLCHAIN || "auto" },
    stdio: "pipe",
  });
  process.env.BERTH_CONTRACT_JSON = outFile;
}

export async function teardown(): Promise<void> {
  if (outFile) {
    try {
      fs.rmSync(path.dirname(outFile), { recursive: true, force: true });
    } catch {
      // Ignore cleanup error for temporary contract directory.
    }
  }
}
