import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ContractParam {
  name: string;
  type: string;
}

export interface ContractMethod {
  name: string;
  file: string;
  line: number;
  build_tags?: string;
  param_count: number;
  params: ContractParam[];
  results: string[];
}

export interface ContractField {
  json_name: string;
  go_name: string;
  type: string;
  optional: boolean;
  is_slice: boolean;
  package: string;
}

export interface ContractStruct {
  id: string;
  fields: ContractField[];
}

export interface DesktopContractManifest {
  methods: ContractMethod[];
  structs: Record<string, ContractStruct>;
}

let cachedManifest: DesktopContractManifest | null = null;

export function loadDesktopContract(): DesktopContractManifest {
  if (cachedManifest) return cachedManifest;
  const fromEnv = process.env.BERTH_CONTRACT_JSON;
  if (fromEnv && fs.existsSync(fromEnv)) {
    cachedManifest = JSON.parse(fs.readFileSync(fromEnv, "utf8")) as DesktopContractManifest;
    return cachedManifest;
  }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const raw = execFileSync("go", ["run", "./scripts/dump_desktop_contract.go"], {
    cwd: repoRoot,
    env: { ...process.env, GOTOOLCHAIN: process.env.GOTOOLCHAIN || "auto" },
    encoding: "utf8",
  });
  cachedManifest = JSON.parse(raw) as DesktopContractManifest;
  return cachedManifest;
}
