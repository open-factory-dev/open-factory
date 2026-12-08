import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ArtifactRef,
  CanonicalIR,
  ExecutionTrace,
  GateDecision,
  PublishResult,
  SignedAttestation,
  Task,
  UsageMetrics,
} from "@open-factory/spec";

export type RunStatus =
  | "PENDING"
  | "RUNNING"
  | "AWAITING_HUMAN"
  | "SUCCEEDED"
  | "BUDGET_EXCEEDED"
  | "GATE_DENIED"
  | "FAILED";

export type StepStatus =
  | "PENDING"
  | "PROVISIONING"
  | "RUNNING"
  | "AWAITING_HUMAN"
  | "RETRYING"
  | "SUCCEEDED"
  | "BUDGET_EXCEEDED"
  | "FAILED";

export interface RunRecord {
  id: string;
  factoryName: string;
  task: Task;
  ir: CanonicalIR;
  status: RunStatus;
  currentStepId?: string;
  totalCostUsd: number;
  startedAt: string;
  finishedAt?: string;
  resumeToken?: string;
  parentRunId?: string;
  replayedFromStep?: string;
  errorMessage?: string;
}

export interface StepExecutionRecord {
  id: string;
  runId: string;
  stepId: string;
  stepKind: string;
  iteration: number;
  status: StepStatus;
  inputs: Record<string, ArtifactRef>;
  outputs: Record<string, ArtifactRef>;
  trace?: ExecutionTrace;
  usage?: UsageMetrics;
  feedback?: string;
  startedAt: string;
  finishedAt?: string;
  errorMessage?: string;
}

export interface StoredGateDecision {
  id: string;
  runId: string;
  publisherName: string;
  gateName: string;
  decision: GateDecision;
  evaluatedAt: string;
}

export interface StoredPublication {
  id: string;
  runId: string;
  publisherName: string;
  result: PublishResult;
  publishedAt: string;
}

export class ControlPlaneStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        factory_name TEXT NOT NULL,
        task_json TEXT NOT NULL,
        ir_json TEXT NOT NULL,
        status TEXT NOT NULL,
        current_step_id TEXT,
        total_cost_usd REAL NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        resume_token TEXT,
        parent_run_id TEXT,
        replayed_from_step TEXT,
        error_message TEXT
      );

      CREATE TABLE IF NOT EXISTS step_executions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        step_kind TEXT NOT NULL,
        iteration INTEGER NOT NULL,
        status TEXT NOT NULL,
        inputs_json TEXT NOT NULL,
        outputs_json TEXT NOT NULL,
        trace_json TEXT,
        usage_json TEXT,
        feedback TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        error_message TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_step_exec_run ON step_executions (run_id, started_at);

      CREATE TABLE IF NOT EXISTS attestations (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        predicate_type TEXT NOT NULL,
        attestation_json TEXT NOT NULL,
        signed_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_attest_run ON attestations (run_id);

      CREATE TABLE IF NOT EXISTS gate_decisions (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        publisher_name TEXT NOT NULL,
        gate_name TEXT NOT NULL,
        verdict TEXT NOT NULL,
        decision_json TEXT NOT NULL,
        evaluated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS publications (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        publisher_name TEXT NOT NULL,
        result_json TEXT NOT NULL,
        published_at TEXT NOT NULL
      );
    `);
  }

  createRun(run: RunRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO runs (
        id, factory_name, task_json, ir_json, status, current_step_id,
        total_cost_usd, started_at, finished_at, resume_token,
        parent_run_id, replayed_from_step, error_message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      run.id,
      run.factoryName,
      JSON.stringify(run.task),
      JSON.stringify(run.ir),
      run.status,
      run.currentStepId ?? null,
      run.totalCostUsd,
      run.startedAt,
      run.finishedAt ?? null,
      run.resumeToken ?? null,
      run.parentRunId ?? null,
      run.replayedFromStep ?? null,
      run.errorMessage ?? null,
    );
  }

  updateRun(
    runId: string,
    patch: Partial<
      Pick<
        RunRecord,
        | "status"
        | "currentStepId"
        | "totalCostUsd"
        | "finishedAt"
        | "resumeToken"
        | "errorMessage"
      >
    >,
  ): void {
    const existing = this.getRun(runId);
    if (!existing) throw new Error(`Run not found: ${runId}`);

    const stmt = this.db.prepare(`
      UPDATE runs SET
        status = ?,
        current_step_id = ?,
        total_cost_usd = ?,
        finished_at = ?,
        resume_token = ?,
        error_message = ?
      WHERE id = ?
    `);
    stmt.run(
      patch.status ?? existing.status,
      patch.currentStepId !== undefined ? patch.currentStepId : existing.currentStepId ?? null,
      patch.totalCostUsd ?? existing.totalCostUsd,
      patch.finishedAt !== undefined ? patch.finishedAt : existing.finishedAt ?? null,
      patch.resumeToken !== undefined ? patch.resumeToken : existing.resumeToken ?? null,
      patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage ?? null,
      runId,
    );
  }

  getRun(runId: string): RunRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM runs WHERE id = ?")
      .get(runId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return this.mapRunRow(row);
  }

  listRuns(limit = 20): RunRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM runs ORDER BY started_at DESC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.mapRunRow(r));
  }

  private mapRunRow(row: Record<string, unknown>): RunRecord {
    return {
      id: String(row.id),
      factoryName: String(row.factory_name),
      task: JSON.parse(String(row.task_json)) as Task,
      ir: JSON.parse(String(row.ir_json)) as CanonicalIR,
      status: String(row.status) as RunStatus,
      currentStepId: row.current_step_id ? String(row.current_step_id) : undefined,
      totalCostUsd: Number(row.total_cost_usd ?? 0),
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : undefined,
      resumeToken: row.resume_token ? String(row.resume_token) : undefined,
      parentRunId: row.parent_run_id ? String(row.parent_run_id) : undefined,
      replayedFromStep: row.replayed_from_step ? String(row.replayed_from_step) : undefined,
      errorMessage: row.error_message ? String(row.error_message) : undefined,
    };
  }

  recordStepExecution(exec: StepExecutionRecord): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO step_executions (
        id, run_id, step_id, step_kind, iteration, status,
        inputs_json, outputs_json, trace_json, usage_json,
        feedback, started_at, finished_at, error_message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      exec.id,
      exec.runId,
      exec.stepId,
      exec.stepKind,
      exec.iteration,
      exec.status,
      JSON.stringify(exec.inputs),
      JSON.stringify(exec.outputs),
      exec.trace ? JSON.stringify(exec.trace) : null,
      exec.usage ? JSON.stringify(exec.usage) : null,
      exec.feedback ?? null,
      exec.startedAt,
      exec.finishedAt ?? null,
      exec.errorMessage ?? null,
    );
  }

  getStepExecutions(runId: string): StepExecutionRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM step_executions WHERE run_id = ? ORDER BY rowid ASC")
      .all(runId) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      stepId: String(row.step_id),
      stepKind: String(row.step_kind),
      iteration: Number(row.iteration),
      status: String(row.status) as StepStatus,
      inputs: JSON.parse(String(row.inputs_json)) as Record<string, ArtifactRef>,
      outputs: JSON.parse(String(row.outputs_json)) as Record<string, ArtifactRef>,
      trace: row.trace_json ? (JSON.parse(String(row.trace_json)) as ExecutionTrace) : undefined,
      usage: row.usage_json ? (JSON.parse(String(row.usage_json)) as UsageMetrics) : undefined,
      feedback: row.feedback ? String(row.feedback) : undefined,
      startedAt: String(row.started_at),
      finishedAt: row.finished_at ? String(row.finished_at) : undefined,
      errorMessage: row.error_message ? String(row.error_message) : undefined,
    }));
  }

  recordAttestation(attestation: SignedAttestation): void {
    const stmt = this.db.prepare(`
      INSERT INTO attestations (id, run_id, step_id, predicate_type, attestation_json, signed_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      attestation.id,
      attestation.runId,
      attestation.stepId,
      attestation.statement.predicateType,
      JSON.stringify(attestation),
      attestation.signedAt,
    );
  }

  getAttestations(runId: string): SignedAttestation[] {
    const rows = this.db
      .prepare("SELECT attestation_json FROM attestations WHERE run_id = ? ORDER BY rowid ASC")
      .all(runId) as Record<string, unknown>[];
    return rows.map((r) => JSON.parse(String(r.attestation_json)) as SignedAttestation);
  }

  recordGateDecision(record: StoredGateDecision): void {
    this.db
      .prepare(
        `INSERT INTO gate_decisions (id, run_id, publisher_name, gate_name, verdict, decision_json, evaluated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.runId,
        record.publisherName,
        record.gateName,
        record.decision.verdict,
        JSON.stringify(record.decision),
        record.evaluatedAt,
      );
  }

  getGateDecisions(runId: string): StoredGateDecision[] {
    const rows = this.db
      .prepare("SELECT * FROM gate_decisions WHERE run_id = ? ORDER BY rowid ASC")
      .all(runId) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      publisherName: String(row.publisher_name),
      gateName: String(row.gate_name),
      decision: JSON.parse(String(row.decision_json)) as GateDecision,
      evaluatedAt: String(row.evaluated_at),
    }));
  }

  recordPublication(pub: StoredPublication): void {
    this.db
      .prepare(
        `INSERT INTO publications (id, run_id, publisher_name, result_json, published_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        pub.id,
        pub.runId,
        pub.publisherName,
        JSON.stringify(pub.result),
        pub.publishedAt,
      );
  }

  getPublications(runId: string): StoredPublication[] {
    const rows = this.db
      .prepare("SELECT * FROM publications WHERE run_id = ? ORDER BY rowid ASC")
      .all(runId) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      runId: String(row.run_id),
      publisherName: String(row.publisher_name),
      result: JSON.parse(String(row.result_json)) as PublishResult,
      publishedAt: String(row.published_at),
    }));
  }

  /**
   * Clones completed upstream step checkpoints and attestations prior to `fromStepId`
   * into a new run record for zero-recompute mid-workflow replay.
   */
  cloneUpstreamForReplay(
    sourceRunId: string,
    newRunId: string,
    fromStepId: string,
  ): {
    sourceRun: RunRecord;
    clonedOutputs: Record<string, ArtifactRef>;
    startIndex: number;
  } {
    const sourceRun = this.getRun(sourceRunId);
    if (!sourceRun) {
      throw new Error(`Cannot replay: source run "${sourceRunId}" not found`);
    }

    const steps = sourceRun.ir.factory.config.workflow.steps;
    const startIndex = steps.findIndex((s) => s.id === fromStepId);
    if (startIndex < 0) {
      throw new Error(
        `Cannot replay: step "${fromStepId}" not found in factory "${sourceRun.factoryName}"`,
      );
    }

    const upstreamStepIds = new Set(steps.slice(0, startIndex).map((s) => s.id));
    const sourceExecs = this.getStepExecutions(sourceRunId);
    const sourceAttestations = this.getAttestations(sourceRunId);

    this.createRun({
      id: newRunId,
      factoryName: sourceRun.factoryName,
      task: sourceRun.task,
      ir: sourceRun.ir,
      status: "RUNNING",
      currentStepId: fromStepId,
      totalCostUsd: 0,
      startedAt: new Date().toISOString(),
      parentRunId: sourceRunId,
      replayedFromStep: fromStepId,
    });

    const clonedOutputs: Record<string, ArtifactRef> = {};
    let idx = 0;
    for (const exec of sourceExecs) {
      if (exec.inputs["repo.bundle"] && !clonedOutputs["repo"]) {
        clonedOutputs["repo"] = exec.inputs["repo.bundle"];
        clonedOutputs["repo.bundle"] = exec.inputs["repo.bundle"];
      }
      if (!upstreamStepIds.has(exec.stepId) || exec.status !== "SUCCEEDED") continue;
      idx += 1;
      this.recordStepExecution({
        ...exec,
        id: `${newRunId}:cloned:${idx}`,
        runId: newRunId,
      });
      for (const [outName, ref] of Object.entries(exec.outputs)) {
        clonedOutputs[`${exec.stepId}.${outName}`] = ref;
      }
    }

    let aIdx = 0;
    for (const att of sourceAttestations) {
      if (!upstreamStepIds.has(att.stepId)) continue;
      aIdx += 1;
      this.recordAttestation({
        ...att,
        id: `${newRunId}:att-cloned:${aIdx}`,
        runId: newRunId,
      });
    }

    return { sourceRun, clonedOutputs, startIndex };
  }

  close(): void {
    this.db.close();
  }
}
