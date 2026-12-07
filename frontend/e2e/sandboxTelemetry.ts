import fs from "node:fs";
import path from "node:path";

export interface AuditRecord {
  timestamp?: string;
  trace_id?: string;
  span_id?: string;
  operation: string;
  stage: string;
  target?: string;
  result: string;
  fields?: Record<string, string>;
}

export interface JournalRecord {
  operation_id: string;
  operation: string;
  trace_id?: string;
  status: string;
  undoable?: boolean;
  steps: Array<{ kind: string; target: string; status?: string; done?: boolean }>;
}

export interface TraceSpanSummary {
  traceId: string;
  spanId: string;
  name: string;
}

export interface CorrelatedTraceCriteria {
  operationPattern?: RegExp;
  stagePattern?: RegExp;
  traceSpanPattern?: RegExp;
  journalStepKind?: string;
  journalStatus?: string;
}

export interface CorrelatedTraceResult {
  traceId: string;
  traceFile: string;
  auditEntry?: AuditRecord;
  journalEntry?: JournalRecord;
  spans: TraceSpanSummary[];
}

export function createTelemetryHelpers(
  dataDir: string,
  runCLIProcess: (args: string[], timeoutMs?: number) => { exitCode: number; stdout: string; stderr: string },
) {
  const flushTelemetry = (): { auditRecords: AuditRecord[]; traceFiles: string[] } => {
    const flushRes = runCLIProcess(["__sandbox-flush-telemetry"], 8_000);
    let flushJson: { ok?: boolean; error?: string } = {};
    try {
      flushJson = JSON.parse(flushRes.stdout || "{}") as { ok?: boolean; error?: string };
    } catch {
      // handled below
    }
    if (flushRes.exitCode !== 0 || flushJson.ok !== true) {
      throw new Error(
        `__sandbox-flush-telemetry failed (exit=${flushRes.exitCode}): stdout=${flushRes.stdout} stderr=${flushRes.stderr}`,
      );
    }
    const auditPath = path.join(dataDir, "logs", "audit.jsonl");
    const auditRecords: AuditRecord[] = [];
    if (fs.existsSync(auditPath)) {
      for (const line of fs.readFileSync(auditPath, "utf8").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          auditRecords.push(JSON.parse(trimmed) as AuditRecord);
        } catch {
          // ignore partial line
        }
      }
    }
    const tracesDir = path.join(dataDir, "logs", "traces");
    const traceFiles = fs.existsSync(tracesDir)
      ? fs
          .readdirSync(tracesDir)
          .filter((f) => f.endsWith(".json"))
          .map((f) => path.join(tracesDir, f))
      : [];
    return { auditRecords, traceFiles };
  };

  const listJournals = (): JournalRecord[] => {
    const jDir = path.join(dataDir, "state", "journal");
    if (!fs.existsSync(jDir)) return [];
    return fs
      .readdirSync(jDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(fs.readFileSync(path.join(jDir, f), "utf8")) as JournalRecord);
  };

  const readTraceSpans = (traceId: string): TraceSpanSummary[] => {
    const cleanId = traceId.trim();
    if (!cleanId) return [];
    const traceFile = path.join(dataDir, "logs", "traces", `${cleanId}.json`);
    if (!fs.existsSync(traceFile)) return [];
    const raw = JSON.parse(fs.readFileSync(traceFile, "utf8")) as {
      resourceSpans?: Array<{
        scopeSpans?: Array<{
          spans?: Array<{ traceId?: string; spanId?: string; name?: string }>;
        }>;
      }>;
    };
    const out: TraceSpanSummary[] = [];
    for (const rs of raw.resourceSpans ?? []) {
      for (const ss of rs.scopeSpans ?? []) {
        for (const sp of ss.spans ?? []) {
          out.push({
            traceId: sp.traceId ?? cleanId,
            spanId: sp.spanId ?? "",
            name: sp.name ?? "",
          });
        }
      }
    }
    return out;
  };

  const expectCorrelatedTrace = (opts: CorrelatedTraceCriteria): CorrelatedTraceResult => {
    const tel = flushTelemetry();
    const journals = listJournals();
    let matchedAudit: AuditRecord | undefined;
    let matchedJournal: JournalRecord | undefined;
    let traceId = "";

    if (opts.journalStepKind || opts.journalStatus) {
      matchedJournal = journals.find((j) => {
        const okStep = !opts.journalStepKind || j.steps.some((s) => s.kind === opts.journalStepKind);
        const okStatus = !opts.journalStatus || j.status === opts.journalStatus;
        return okStep && okStatus && Boolean(j.trace_id);
      });
      if (!matchedJournal?.trace_id) {
        throw new Error(
          `No journal with trace_id matched step=${opts.journalStepKind ?? "*"} status=${opts.journalStatus ?? "*"}. Journals=${JSON.stringify(journals)}`,
        );
      }
      traceId = matchedJournal.trace_id;
    }

    if (opts.operationPattern || opts.stagePattern) {
      matchedAudit = tel.auditRecords.find((a) => {
        const okOp = !opts.operationPattern || opts.operationPattern.test(a.operation);
        const okStage = !opts.stagePattern || opts.stagePattern.test(a.stage);
        return okOp && okStage && Boolean(a.trace_id) && (!traceId || a.trace_id === traceId);
      });
      if (!traceId) {
        traceId = matchedAudit?.trace_id ?? "";
      }
    }

    if (!traceId) {
      throw new Error(
        `No correlated trace_id found in audit.jsonl (${tel.auditRecords.length} records) or journals (${journals.length}) for ${opts.operationPattern?.toString() ?? "criteria"}`,
      );
    }

    const traceFile = path.join(dataDir, "logs", "traces", `${traceId}.json`);
    if (!fs.existsSync(traceFile)) {
      throw new Error(`Expected correlated OTel trace file missing: ${traceFile}`);
    }
    const spans = readTraceSpans(traceId);
    if (spans.length === 0) {
      throw new Error(`Correlated trace file ${traceFile} contains zero spans`);
    }
    if (opts.traceSpanPattern && !spans.some((s) => opts.traceSpanPattern!.test(s.name))) {
      throw new Error(
        `Trace ${traceId} spans [${spans.map((s) => s.name).join(", ")}] did not match ${opts.traceSpanPattern}`,
      );
    }
    return { traceId, traceFile, auditEntry: matchedAudit, journalEntry: matchedJournal, spans };
  };

  return {
    flushTelemetry,
    listJournals,
    readTraceSpans,
    expectCorrelatedTrace,
  };
}
