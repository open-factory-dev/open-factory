import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  parseDurationMs,
  type ApproveStep,
  type ArtifactRef,
  type CanonicalIR,
  type Digest,
  type ExecutionTrace,
  type FactoryStep,
  type HumanArtifactPreview,
  type HumanChannel,
  type PublisherDriver,
  type SandboxDriver,
  type Task,
  type UsageMetrics,
  type VerifierDriver,
  type VerifyStep,
  type WorkerDriver,
  type WorkStep,
} from "@open-factory/spec";
import { LocalArtifactRouter, sha256Buffer, type ArtifactRouter } from "./cas.js";
import { GateBroker } from "./gate.js";
import { HookRunner } from "./hooks.js";
import { LedgerSigner } from "./ledger.js";
import { LlmCredentialProxy } from "./proxy.js";
import { snapshotRepoToCas } from "./repo.js";
import { ControlPlaneStore, type RunRecord } from "./store.js";

export interface ControlPlanePlugins {
  sandboxes: Map<string, SandboxDriver>;
  workers: Map<string, WorkerDriver>;
  verifiers: Map<string, VerifierDriver>;
  publishers: Map<string, PublisherDriver>;
  channels?: Map<string, HumanChannel>;
  /**
   * Control-Plane-verified isolated SandboxDriver instances (e.g., built-in Docker/Firecracker drivers).
   * Never populated with unverified third-party plugin instances; prevents capability string spoofing (N6).
   */
  trustedIsolatedDrivers?: Set<SandboxDriver>;
}

export interface EngineEvent {
  type:
    | "run:started"
    | "step:started"
    | "step:log"
    | "step:succeeded"
    | "step:retry"
    | "step:awaiting-human"
    | "step:failed"
    | "gate:evaluated"
    | "publisher:published"
    | "run:finished";
  runId: string;
  stepId?: string;
  iteration?: number;
  message: string;
  data?: Record<string, unknown>;
}

export interface RunOptions {
  onEvent?: (event: EngineEvent) => void;
  publisherFilter?: string[];
  repoPath?: string;
  /** Org-controlled repository identifier (e.g. "org/repo") for gate `matchRepo` binding (N4). */
  repoId?: string;
  enableProxy?: boolean;
  /** Override the channel/worker used for `approve` steps (e.g., swap slack-approval -> manual-approval). */
  channelOverride?: string;
  /** Opt in to running untrusted local-process sandboxes/verifiers on the host (SLSA L0, untrusted). */
  allowUnsafeLocal?: boolean;
  /**
   * Fail closed if a step uses an unverified/unisolated sandbox without `allowUnsafeLocal`.
   * Defaults to `true` (safe-by-default library behavior, N5).
   */
  requireIsolatedRuntime?: boolean;
  /** Fail closed if a publisher runs with zero policy gates loaded (closes N4). */
  requireGates?: boolean;
  /** True only when attestation signing runs in an isolated signer/KMS separate from the build host (enables SLSA L3). */
  isolatedSigner?: boolean;
}

function generateResumeToken(prefix = "approve"): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

function safeTokenEquals(expected: string | undefined, actual: string): boolean {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface ResumeOptions extends RunOptions {
  responsePayload?: Record<string, unknown> | string;
  revise?: boolean;
  feedback?: string;
}

export type SubFactoryResolver = (
  usesRef: string,
  parentWorkspaceRoot: string,
) => Promise<{ ir: CanonicalIR; workspaceRoot: string }>;

const MAX_SUBFACTORY_DEPTH = 5;

export interface RunSummary {
  run: RunRecord;
  artifacts: Record<string, ArtifactRef>;
  attestationCount: number;
  gateVerdict: "ALLOW" | "DENY" | "ESCALATE_HUMAN" | "SKIPPED";
  publications: Array<{ publisherName: string; publishId: string; url?: string }>;
}

export class WorkflowEngine {
  readonly store: ControlPlaneStore;
  readonly cas: ArtifactRouter;
  readonly ledger: LedgerSigner;
  readonly gateBroker: GateBroker;
  readonly hookRunner: HookRunner;
  readonly plugins: ControlPlanePlugins;
  private readonly workspaceRoot: string;
  private readonly subFactoryResolver?: SubFactoryResolver;

  constructor(params: {
    stateDir: string;
    workspaceRoot?: string;
    store?: ControlPlaneStore;
    cas?: ArtifactRouter;
    ledger?: LedgerSigner;
    gateBroker?: GateBroker;
    hookRunner?: HookRunner;
    plugins: ControlPlanePlugins;
    subFactoryResolver?: SubFactoryResolver;
  }) {
    this.workspaceRoot = params.workspaceRoot ?? process.cwd();
    this.store = params.store ?? new ControlPlaneStore(path.join(params.stateDir, "control-plane.db"));
    this.cas = params.cas ?? new LocalArtifactRouter(params.stateDir);
    this.ledger = params.ledger ?? LedgerSigner.loadOrCreate(path.join(params.stateDir, "keys"));
    this.gateBroker = params.gateBroker ?? new GateBroker();
    this.hookRunner = params.hookRunner ?? new HookRunner(this.workspaceRoot);
    this.plugins = params.plugins;
    this.subFactoryResolver = params.subFactoryResolver;
  }

  async run(ir: CanonicalIR, task: Task, opts: RunOptions = {}): Promise<RunSummary> {
    const runId = `run_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();

    const effectiveRepoPath =
      opts.repoPath ??
      (typeof task.payload.repoPath === "string"
        ? path.resolve(this.workspaceRoot, task.payload.repoPath)
        : undefined);

    // Persist repo reference on task payload so paused runs retain PR target across resume()
    const storedTask: Task =
      effectiveRepoPath && typeof task.payload._repoRef !== "string"
        ? { ...task, payload: { ...task.payload, _repoRef: effectiveRepoPath } }
        : task;

    this.store.createRun({
      id: runId,
      factoryName: ir.factory.metadata.name,
      task: storedTask,
      ir,
      status: "RUNNING",
      totalCostUsd: 0,
      startedAt: now,
    });

    const taskRef = await this.cas.put(
      "task.json",
      JSON.stringify(storedTask, null, 2),
      "application/json",
    );

    const artifactMap: Record<string, ArtifactRef> = {
      task: taskRef,
    };

    if (effectiveRepoPath) {
      const repoRef = await snapshotRepoToCas(effectiveRepoPath, this.cas);
      artifactMap["repo"] = repoRef;
      artifactMap["repo.bundle"] = repoRef;
      opts.onEvent?.({
        type: "run:started",
        runId,
        message: `Snapshotted repo "${effectiveRepoPath}" -> ${repoRef.digest}`,
      });
    }

    opts.onEvent?.({
      type: "run:started",
      runId,
      message: `Started workflow "${ir.factory.metadata.name}" for task "${storedTask.title}"`,
    });

    return this.executeFromIndex(runId, ir, storedTask, artifactMap, 0, {
      ...opts,
      repoPath: effectiveRepoPath,
    });
  }

  async replay(
    sourceRunId: string,
    fromStepId: string,
    opts: RunOptions = {},
  ): Promise<RunSummary> {
    const newRunId = `run_${randomUUID().slice(0, 12)}`;
    const { sourceRun, clonedOutputs, startIndex } = this.store.cloneUpstreamForReplay(
      sourceRunId,
      newRunId,
      fromStepId,
    );

    const taskRef = await this.cas.put(
      "task.json",
      JSON.stringify(sourceRun.task, null, 2),
      "application/json",
    );

    const artifactMap: Record<string, ArtifactRef> = {
      task: taskRef,
      ...clonedOutputs,
    };

    opts.onEvent?.({
      type: "run:started",
      runId: newRunId,
      stepId: fromStepId,
      message: `Replaying run ${sourceRunId} from step "${fromStepId}" (reusing ${Object.keys(clonedOutputs).length} cached artifacts)`,
    });

    return this.executeFromIndex(
      newRunId,
      sourceRun.ir,
      sourceRun.task,
      artifactMap,
      startIndex,
      opts,
    );
  }

  async resume(
    runId: string,
    resumeToken: string,
    approved: boolean,
    opts: ResumeOptions = {},
  ): Promise<RunSummary> {
    const run = this.store.getRun(runId);
    if (!run) throw new Error(`Run "${runId}" not found`);
    if (run.status !== "AWAITING_HUMAN") {
      throw new Error(`Run "${runId}" is not awaiting human approval (status=${run.status})`);
    }
    if (!safeTokenEquals(run.resumeToken, resumeToken)) {
      throw new Error(`Invalid resume token for run "${runId}"`);
    }

    const steps = run.ir.factory.config.workflow.steps;
    const currentIdx = steps.findIndex((s) => s.id === run.currentStepId);
    if (currentIdx < 0) {
      throw new Error(`Paused step "${run.currentStepId}" not found`);
    }
    const pausedStep = steps[currentIdx]!;

    // Reconstruct artifact map from prior completed steps (needed for both approve & revise)
    const taskRef = await this.cas.put(
      "task.json",
      JSON.stringify(run.task, null, 2),
      "application/json",
    );
    const artifactMap: Record<string, ArtifactRef> = { task: taskRef };
    const priorExecs = this.store.getStepExecutions(runId);
    for (const exec of priorExecs) {
      if (exec.inputs["repo.bundle"] && !artifactMap["repo"]) {
        artifactMap["repo"] = exec.inputs["repo.bundle"];
        artifactMap["repo.bundle"] = exec.inputs["repo.bundle"];
      }
      if (exec.status === "SUCCEEDED") {
        for (const [k, v] of Object.entries(exec.outputs)) {
          artifactMap[`${exec.stepId}.${k}`] = v;
        }
      }
    }

    // Handle Human Checkpoint Revise Loopback (`--revise "feedback"` with `onReject.loopTo`)
    const wantsRevise =
      Boolean(opts.revise) ||
      (!approved &&
        pausedStep.kind === "approve" &&
        Boolean(pausedStep.onReject) &&
        Boolean(opts.feedback));

    if (wantsRevise) {
      if (pausedStep.kind !== "approve" || !pausedStep.onReject) {
        throw new Error(
          `Cannot revise at step "${pausedStep.id}": no onReject.loopTo configured on this approve step.`,
        );
      }
      const approveAttempts = priorExecs.filter((e) => e.stepId === pausedStep.id).length;
      if (approveAttempts >= pausedStep.onReject.maxIterations) {
        const reason = `Human revision limit (${pausedStep.onReject.maxIterations}) reached at step "${pausedStep.id}"`;
        this.store.updateRun(runId, {
          status: "FAILED",
          finishedAt: new Date().toISOString(),
          errorMessage: reason,
        });
        await this.hookRunner.fire(run.ir.factory.config.hooks, "onFailure", {
          runId,
          factoryName: run.factoryName,
          stepId: pausedStep.id,
          status: "FAILED",
          error: reason,
        });
        await this.hookRunner.fire(run.ir.factory.config.hooks, "afterRun", {
          runId,
          factoryName: run.factoryName,
          status: "FAILED",
          error: reason,
        });
        opts.onEvent?.({ type: "run:finished", runId, message: reason });
        return this.buildSummary(runId, artifactMap, "SKIPPED");
      }

      const loopIdx = steps.findIndex((s) => s.id === pausedStep.onReject!.loopTo);
      if (loopIdx < 0) {
        throw new Error(`onReject.loopTo target "${pausedStep.onReject.loopTo}" not found`);
      }

      const feedbackText =
        opts.feedback ??
        (typeof opts.responsePayload === "string"
          ? opts.responsePayload
          : opts.responsePayload
            ? JSON.stringify(opts.responsePayload, null, 2)
            : "Human reviewer requested revisions.");

      opts.onEvent?.({
        type: "step:retry",
        runId,
        stepId: pausedStep.id,
        iteration: approveAttempts,
        message: `Human requested revision; looping back to "${pausedStep.onReject.loopTo}" (${approveAttempts}/${pausedStep.onReject.maxIterations})`,
      });
      await this.hookRunner.fire(run.ir.factory.config.hooks, "onRetry", {
        runId,
        factoryName: run.factoryName,
        stepId: pausedStep.id,
        stepKind: pausedStep.kind,
        iteration: approveAttempts,
        status: "RETRYING",
        data: {
          loopTo: pausedStep.onReject.loopTo,
          maxIterations: pausedStep.onReject.maxIterations,
          humanFeedback: feedbackText,
        },
      });

      const restoredRepoPath =
        opts.repoPath ??
        (typeof run.task.payload._repoRef === "string" ? run.task.payload._repoRef : undefined);
      this.store.updateRun(runId, { status: "RUNNING", resumeToken: undefined });
      return this.executeFromIndex(
        runId,
        run.ir,
        run.task,
        artifactMap,
        loopIdx,
        { ...opts, repoPath: restoredRepoPath },
        feedbackText,
      );
    }

    if (!approved) {
      const reason = `Human approval rejected at step "${run.currentStepId}"`;
      this.store.updateRun(runId, {
        status: "FAILED",
        finishedAt: new Date().toISOString(),
        errorMessage: reason,
      });
      await this.hookRunner.fire(run.ir.factory.config.hooks, "onFailure", {
        runId,
        factoryName: run.factoryName,
        stepId: run.currentStepId,
        status: "FAILED",
        error: reason,
      });
      await this.hookRunner.fire(run.ir.factory.config.hooks, "afterRun", {
        runId,
        factoryName: run.factoryName,
        status: "FAILED",
        error: reason,
      });
      return this.buildSummary(runId, artifactMap, "SKIPPED");
    }

    // If human supplied structured Q&A answers on resume, persist as immutable CAS Artifact
    if (opts.responsePayload !== undefined && run.currentStepId) {
      const content =
        typeof opts.responsePayload === "string"
          ? opts.responsePayload
          : JSON.stringify(opts.responsePayload, null, 2);
      const mediaType =
        typeof opts.responsePayload === "string" ? "text/plain" : "application/json";
      const fileName = typeof opts.responsePayload === "string" ? "answers.txt" : "answers.json";
      const answersRef = await this.cas.put(fileName, content, mediaType);
      artifactMap[`${run.currentStepId}.answers`] = answersRef;
      artifactMap[`${run.currentStepId}.${fileName}`] = answersRef;
      artifactMap["answers"] = answersRef;
    }

    const restoredRepoPath =
      opts.repoPath ??
      (typeof run.task.payload._repoRef === "string" ? run.task.payload._repoRef : undefined);
    const resumeOpts: RunOptions = { ...opts, repoPath: restoredRepoPath };

    this.store.updateRun(runId, { status: "RUNNING", resumeToken: undefined });
    return this.executeFromIndex(runId, run.ir, run.task, artifactMap, currentIdx + 1, resumeOpts);
  }

  private async executeFromIndex(
    runId: string,
    ir: CanonicalIR,
    task: Task,
    artifactMap: Record<string, ArtifactRef>,
    startIndex: number,
    opts: RunOptions,
    initialFeedback?: string,
  ): Promise<RunSummary> {
    const workflow = ir.factory.config.workflow;
    const steps = workflow.steps;
    const budget = workflow.budget;
    const maxDurationMs = budget?.maxDuration ? parseDurationMs(budget.maxDuration) : undefined;
    const maxCostUsd = budget?.maxCostUsd;
    const runStartMs = Date.now();
    const abortController = new AbortController();

    let durationTimer: NodeJS.Timeout | undefined;
    if (maxDurationMs) {
      durationTimer = setTimeout(() => {
        abortController.abort(new Error(`Workflow budget exceeded: maxDuration ${budget?.maxDuration}`));
      }, maxDurationMs);
    }

    const hooks = ir.factory.config.hooks;
    const factoryName = ir.factory.metadata.name;
    const useProxy = Boolean(budget?.enforceProxyMetering || opts.enableProxy);
    let proxy: LlmCredentialProxy | undefined;

    if (useProxy) {
      proxy = new LlmCredentialProxy({
        maxCostUsd,
        onBudgetExceeded: (stats) => {
          abortController.abort(
            new Error(
              `Control-Plane Proxy hard budget exceeded: $${stats.totalCostUsd.toFixed(4)} > $${maxCostUsd?.toFixed(2)}`,
            ),
          );
        },
      });
      await proxy.start();
    }

    const stepIterations = new Map<string, number>();
    for (const prev of this.store.getStepExecutions(runId)) {
      stepIterations.set(prev.stepId, Math.max(stepIterations.get(prev.stepId) ?? 0, prev.iteration));
    }
    let totalCostUsd = this.store.getRun(runId)?.totalCostUsd ?? 0;
    let pendingFeedback: string | undefined = initialFeedback;

    try {
      if (startIndex === 0) {
        await this.hookRunner.fire(hooks, "beforeRun", {
          runId,
          factoryName,
          status: "RUNNING",
          data: { taskId: task.id, taskTitle: task.title, proxyActive: useProxy },
        });
      }

      let idx = startIndex;
      while (idx < steps.length) {
        if (abortController.signal.aborted) {
          const reason =
            abortController.signal.reason instanceof Error
              ? abortController.signal.reason.message
              : `Workflow exceeded maxDuration (${budget?.maxDuration})`;
          return await this.failBudget(runId, factoryName, hooks, artifactMap, reason, opts);
        }
        if (maxCostUsd !== undefined && totalCostUsd > maxCostUsd) {
          return await this.failBudget(
            runId,
            factoryName,
            hooks,
            artifactMap,
            `${useProxy ? "Proxy-metered" : "Advisory"} cost $${totalCostUsd.toFixed(4)} exceeded maxCostUsd $${maxCostUsd.toFixed(2)}`,
            opts,
          );
        }

        const step = steps[idx]!;
        const iteration = (stepIterations.get(step.id) ?? 0) + 1;
        stepIterations.set(step.id, iteration);

        this.store.updateRun(runId, { currentStepId: step.id, totalCostUsd });
        opts.onEvent?.({
          type: "step:started",
          runId,
          stepId: step.id,
          iteration,
          message: `Running ${step.kind} step "${step.id}" (iteration ${iteration})`,
        });

        await this.hookRunner.fire(hooks, "beforeStep", {
          runId,
          factoryName,
          stepId: step.id,
          stepKind: step.kind,
          iteration,
          status: "RUNNING",
        });

        if (step.kind === "work") {
          const stepCost = await this.executeWorkStep(
            runId,
            ir,
            task,
            step,
            iteration,
            artifactMap,
            pendingFeedback,
            abortController.signal,
            opts,
            proxy,
          );
          pendingFeedback = undefined;
          totalCostUsd += stepCost;
          this.store.updateRun(runId, { totalCostUsd });
          await this.hookRunner.fire(hooks, "afterStep", {
            runId,
            factoryName,
            stepId: step.id,
            stepKind: step.kind,
            iteration,
            status: "SUCCEEDED",
            data: { stepCostUsd: stepCost, totalCostUsd },
          });
          idx += 1;
        } else if (step.kind === "verify") {
          const outcome = await this.executeVerifyStep(
            runId,
            ir,
            step,
            iteration,
            artifactMap,
            abortController.signal,
            opts,
          );
          if (outcome.passed) {
            await this.hookRunner.fire(hooks, "afterStep", {
              runId,
              factoryName,
              stepId: step.id,
              stepKind: step.kind,
              iteration,
              status: "SUCCEEDED",
              data: { passRate: outcome.passRate },
            });
            idx += 1;
          } else if (step.onFailure && iteration < step.onFailure.maxIterations) {
            const loopIdx = steps.findIndex((s) => s.id === step.onFailure!.loopTo);
            pendingFeedback = outcome.sanitizedFeedback;
            opts.onEvent?.({
              type: "step:retry",
              runId,
              stepId: step.id,
              iteration,
              message: `Verification failed (passRate=${outcome.passRate}); looping to "${step.onFailure.loopTo}" (${iteration}/${step.onFailure.maxIterations})`,
            });
            await this.hookRunner.fire(hooks, "onRetry", {
              runId,
              factoryName,
              stepId: step.id,
              stepKind: step.kind,
              iteration,
              status: "RETRYING",
              data: {
                loopTo: step.onFailure.loopTo,
                maxIterations: step.onFailure.maxIterations,
                passRate: outcome.passRate,
              },
            });
            idx = loopIdx;
          } else {
            const reason = `Verification step "${step.id}" failed after ${iteration} attempt(s): ${outcome.sanitizedFeedback}`;
            this.store.updateRun(runId, {
              status: "FAILED",
              finishedAt: new Date().toISOString(),
              errorMessage: reason,
            });
            await this.hookRunner.fire(hooks, "onFailure", {
              runId,
              factoryName,
              stepId: step.id,
              stepKind: step.kind,
              iteration,
              status: "FAILED",
              error: reason,
            });
            await this.hookRunner.fire(hooks, "afterRun", {
              runId,
              factoryName,
              status: "FAILED",
              error: reason,
            });
            opts.onEvent?.({ type: "run:finished", runId, message: reason });
            return this.buildSummary(runId, artifactMap, "SKIPPED");
          }
        } else if (step.kind === "approve") {
          const outcome = await this.executeApproveStep(
            runId,
            step,
            iteration,
            artifactMap,
            abortController.signal,
            opts,
          );
          if (outcome.awaitingHuman) {
            this.store.updateRun(runId, {
              status: "AWAITING_HUMAN",
              currentStepId: step.id,
              resumeToken: outcome.resumeToken,
            });
            await this.hookRunner.fire(hooks, "onAwaitingHuman", {
              runId,
              factoryName,
              stepId: step.id,
              stepKind: step.kind,
              iteration,
              status: "AWAITING_HUMAN",
              resumeToken: outcome.resumeToken,
            });
            opts.onEvent?.({
              type: "step:awaiting-human",
              runId,
              stepId: step.id,
              message: `Workflow paused at zero compute awaiting approval (token=${outcome.resumeToken})`,
            });
            return this.buildSummary(runId, artifactMap, "SKIPPED");
          }
          await this.hookRunner.fire(hooks, "afterStep", {
            runId,
            factoryName,
            stepId: step.id,
            stepKind: step.kind,
            iteration,
            status: "SUCCEEDED",
          });
          idx += 1;
        } else if (step.kind === "factory") {
          const subCost = await this.executeFactoryStep(
            runId,
            task,
            step,
            iteration,
            artifactMap,
            abortController.signal,
            opts,
            proxy,
            this.workspaceRoot,
            0,
          );
          totalCostUsd += subCost;
          this.store.updateRun(runId, { totalCostUsd });
          await this.hookRunner.fire(hooks, "afterStep", {
            runId,
            factoryName,
            stepId: step.id,
            stepKind: step.kind,
            iteration,
            status: "SUCCEEDED",
            data: { uses: step.uses, subCostUsd: subCost },
          });
          idx += 1;
        }

        if (maxDurationMs && Date.now() - runStartMs > maxDurationMs) {
          return await this.failBudget(
            runId,
            factoryName,
            hooks,
            artifactMap,
            `Workflow exceeded maxDuration (${budget?.maxDuration})`,
            opts,
          );
        }
        if (maxCostUsd !== undefined && totalCostUsd > maxCostUsd) {
          return await this.failBudget(
            runId,
            factoryName,
            hooks,
            artifactMap,
            `${useProxy ? "Proxy-metered" : "Advisory"} cost $${totalCostUsd.toFixed(4)} exceeded maxCostUsd $${maxCostUsd.toFixed(2)}`,
            opts,
          );
        }
      }

      // All steps succeeded -> evaluate Gates and run Publishers
      const attestations = this.store.getAttestations(runId);
      const ledgerView = this.ledger.buildSummaryView(runId, attestations);
      const publishers = ir.factory.config.publishers.filter(
        (p) => !opts.publisherFilter || opts.publisherFilter.includes(p.name),
      );

      let overallVerdict: RunSummary["gateVerdict"] = "ALLOW";

      for (const pub of publishers) {
        const isLivePublish = pub.options?.dryRun !== true;
        const gateEval = await this.gateBroker.evaluateForPublisher({
          gates: ir.gates,
          requiredGateNames: pub.requireGates,
          factoryLabels: ir.factory.metadata.labels,
          publisherName: pub.name,
          repoId: opts.repoId ?? (typeof pub.options?.repo === "string" ? pub.options.repo : undefined),
          requireAtLeastOneGate: opts.requireGates ?? isLivePublish,
          ledger: ledgerView,
        });

        for (const r of gateEval.results) {
          this.store.recordGateDecision({
            id: `gate_${randomUUID().slice(0, 10)}`,
            runId,
            publisherName: pub.name,
            gateName: r.gateName,
            decision: r.decision,
            evaluatedAt: new Date().toISOString(),
          });
          opts.onEvent?.({
            type: "gate:evaluated",
            runId,
            message: `Gate "${r.gateName}" for publisher "${pub.name}": ${r.decision.verdict}`,
            data: { gateName: r.gateName, verdict: r.decision.verdict, violations: r.decision.violations },
          });
        }

        if (gateEval.verdict !== "ALLOW") {
          overallVerdict = gateEval.verdict;
          const violationText = gateEval.results
            .flatMap((r) => r.decision.violations.map((v) => `[${v.gate}/${v.ruleId}] ${v.message}`))
            .join("; ");
          const finalStatus = gateEval.verdict === "ESCALATE_HUMAN" ? "AWAITING_HUMAN" : "GATE_DENIED";
          this.store.updateRun(runId, {
            status: finalStatus,
            finishedAt: new Date().toISOString(),
            errorMessage: `Gate ${gateEval.verdict} for publisher "${pub.name}": ${violationText}`,
          });
          await this.hookRunner.fire(hooks, "onGateDeny", {
            runId,
            factoryName,
            status: finalStatus,
            error: violationText,
            data: { publisherName: pub.name, verdict: gateEval.verdict },
          });
          await this.hookRunner.fire(hooks, "afterRun", {
            runId,
            factoryName,
            status: finalStatus,
            error: violationText,
          });
          opts.onEvent?.({
            type: "run:finished",
            runId,
            message: `Promotion blocked by Gate (${gateEval.verdict}): ${violationText}`,
          });
          return this.buildSummary(runId, artifactMap, overallVerdict);
        }

        const pubDriver = this.plugins.publishers.get(pub.driver);
        if (!pubDriver) {
          throw new Error(`No PublisherDriver registered for driver "${pub.driver}"`);
        }

        const pubResult = await pubDriver.publish({
          runId,
          factoryName: ir.factory.metadata.name,
          publisherName: pub.name,
          task,
          artifacts: artifactMap,
          ledger: ledgerView,
          options: {
            ...pub.options,
            gateMatched: gateEval.results.length > 0 && gateEval.verdict === "ALLOW",
            ...(opts.repoPath ? { localRepoPath: opts.repoPath } : {}),
            casPaths: Object.fromEntries(
              Object.entries(artifactMap).map(([k, ref]) => [k, this.cas.resolveLocalPath(ref)]),
            ),
          },
        });

        this.store.recordPublication({
          id: `pub_${randomUUID().slice(0, 10)}`,
          runId,
          publisherName: pub.name,
          result: pubResult,
          publishedAt: new Date().toISOString(),
        });

        opts.onEvent?.({
          type: "publisher:published",
          runId,
          message: `Published via "${pub.name}": ${pubResult.summary}`,
          data: { publishId: pubResult.publishId, url: pubResult.url },
        });
      }

      this.store.updateRun(runId, {
        status: "SUCCEEDED",
        finishedAt: new Date().toISOString(),
        totalCostUsd,
      });

      await this.hookRunner.fire(hooks, "afterRun", {
        runId,
        factoryName,
        status: "SUCCEEDED",
        data: { totalCostUsd, gateVerdict: overallVerdict },
      });

      opts.onEvent?.({
        type: "run:finished",
        runId,
        message: `Workflow "${ir.factory.metadata.name}" succeeded`,
      });

      return this.buildSummary(runId, artifactMap, overallVerdict);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isBudget = abortController.signal.aborted;
      const status = isBudget ? "BUDGET_EXCEEDED" : "FAILED";
      this.store.updateRun(runId, {
        status,
        finishedAt: new Date().toISOString(),
        errorMessage: msg,
      });
      await this.hookRunner
        .fire(hooks, "onFailure", {
          runId,
          factoryName,
          status,
          error: msg,
        })
        .catch(() => undefined);
      await this.hookRunner
        .fire(hooks, "afterRun", {
          runId,
          factoryName,
          status,
          error: msg,
        })
        .catch(() => undefined);
      opts.onEvent?.({ type: "run:finished", runId, message: `Run failed: ${msg}` });
      return this.buildSummary(runId, artifactMap, "SKIPPED");
    } finally {
      if (durationTimer) clearTimeout(durationTimer);
      if (proxy) await proxy.stop().catch(() => undefined);
    }
  }

  private async executeWorkStep(
    runId: string,
    ir: CanonicalIR,
    task: Task,
    step: WorkStep,
    iteration: number,
    artifactMap: Record<string, ArtifactRef>,
    retryFeedback: string | undefined,
    signal: AbortSignal,
    opts: RunOptions,
    proxy?: LlmCredentialProxy,
  ): Promise<number> {
    const sandboxCfg = ir.factory.config.sandboxes[step.sandbox];
    if (!sandboxCfg) {
      throw new Error(`Sandbox "${step.sandbox}" not found in config.sandboxes`);
    }
    if (sandboxCfg.egressAllowlist && sandboxCfg.egressAllowlist.length > 0) {
      throw new Error(
        `Sandbox "${step.sandbox}" defines egressAllowlist, which is not enforced by current drivers. Use egress: deny-all or remove egressAllowlist.`,
      );
    }
    const sandboxDriver = this.plugins.sandboxes.get(sandboxCfg.driver);
    if (!sandboxDriver) {
      throw new Error(`No SandboxDriver registered for driver "${sandboxCfg.driver}"`);
    }

    // Safe-by-default library isolation (N5) + verified runtime trust (N6):
    // Never trust self-declared plugin capability strings; require a Control-Plane-trusted
    // isolated driver instance (e.g. built-in Docker/Firecracker) unless allowUnsafeLocal is set.
    const requireIsolatedRuntime = opts.requireIsolatedRuntime ?? true;
    const isTrustedIsolatedDriver = Boolean(
      this.plugins.trustedIsolatedDrivers?.has(sandboxDriver),
    );

    if (!isTrustedIsolatedDriver && requireIsolatedRuntime && !opts.allowUnsafeLocal) {
      throw new Error(
        `Sandbox "${step.sandbox}" uses unverified/unisolated driver "${sandboxCfg.driver}", which cannot be trusted for isolated execution. Use a Control-Plane-verified Docker/Firecracker runtime, or explicitly pass --unsafe-local / allowUnsafeLocal: true (SLSA L0).`,
      );
    }

    const stepInputs = this.resolveStepInputs(step.inputs, artifactMap);
    if (retryFeedback) {
      stepInputs["feedback.txt"] = await this.cas.put(
        "feedback.txt",
        retryFeedback,
        "text/plain",
      );
    }

    const startedAt = new Date().toISOString();
    const execId = `${runId}:${step.id}:${iteration}`;
    const tmpRoot = path.join(os.tmpdir(), "open-factory", runId, `${step.id}-${iteration}`);
    const inputDir = path.join(tmpRoot, "in");
    const outputDir = path.join(tmpRoot, "out");
    await mkdir(inputDir, { recursive: true });
    await mkdir(outputDir, { recursive: true });

    await this.cas.materializeInputs(stepInputs, inputDir);

    const handle = await sandboxDriver.create({
      runId,
      stepId: step.id,
      iteration,
      config: sandboxCfg,
      signal,
    });

    try {
      const proxyBefore = proxy?.getStats();
      const useContainerUds = Boolean(
        proxy && isTrustedIsolatedDriver && sandboxCfg.driver === "docker" && proxy.getSocketPath(),
      );
      const proxyEnv = proxy ? proxy.getSandboxEnv({ containerUds: useContainerUds }) : {};
      const timeoutMs = step.timeout ? parseDurationMs(step.timeout) : undefined;
      const execResult = await sandboxDriver.exec({
        handle,
        workerRef: step.worker,
        command: step.command,
        inputDir,
        outputDir,
        proxySocketPath: useContainerUds ? proxy?.getSocketPath() : undefined,
        env: {
          ...sandboxCfg.env,
          ...proxyEnv,
          FACTORY_RUN_ID: runId,
          FACTORY_STEP_ID: step.id,
          FACTORY_ITERATION: String(iteration),
          ...(step.prompt ? { FACTORY_STEP_PROMPT: step.prompt } : {}),
          ...(step.outputs.length > 0 ? { FACTORY_STEP_OUTPUTS: step.outputs.join(",") } : {}),
          ...(step.readOnly !== undefined ? { FACTORY_READ_ONLY: String(step.readOnly) } : {}),
        },
        timeoutMs,
        signal,
        onLog: (stream, line) => {
          opts.onEvent?.({
            type: "step:log",
            runId,
            stepId: step.id,
            iteration,
            message: `[${stream}] ${line}`,
          });
        },
      });

      if (execResult.exitCode !== 0) {
        this.store.recordStepExecution({
          id: execId,
          runId,
          stepId: step.id,
          stepKind: step.kind,
          iteration,
          status: "FAILED",
          inputs: stepInputs,
          outputs: {},
          startedAt,
          finishedAt: new Date().toISOString(),
          errorMessage: `Worker exited with code ${execResult.exitCode}: ${execResult.stderr.slice(-500)}`,
        });
        throw new Error(
          `Work step "${step.id}" exited with code ${execResult.exitCode}: ${execResult.stderr.slice(-1200)}`,
        );
      }

      // Parse optional /factory/out/trace.json and /factory/out/vuln-summary.json
      const traceMeta = await this.readOptionalJson<{
        model?: string;
        promptHash?: Digest;
        toolCalls?: number;
        inputTokens?: number;
        outputTokens?: number;
        costUsd?: number;
      }>(path.join(outputDir, "trace.json"));

      const vulnSummary = await this.readOptionalJson<{
        scanner?: string;
        criticalVulns: number;
        highVulns?: number;
        mediumVulns?: number;
        lowVulns?: number;
      }>(path.join(outputDir, "vuln-summary.json"));

      // Collect output artifacts from /factory/out
      const outputs: Record<string, ArtifactRef> = {};
      const outFiles = (await readdir(outputDir)).sort();
      for (const file of outFiles) {
        if (file === "trace.json" || file === "vuln-summary.json") continue;
        const full = path.join(outputDir, file);
        const info = await stat(full);
        if (!info.isFile()) continue;
        const ref = await this.cas.putFile(file, full);
        const key = file.replace(/\.[^.]+$/, "");
        outputs[file] = ref;
        if (!outputs[key]) outputs[key] = ref;
      }

      // Bind declared output names cleanly
      for (const declared of step.outputs) {
        const ref = outputs[declared];
        if (ref) {
          artifactMap[`${step.id}.${declared}`] = ref;
          artifactMap[declared] = ref;
        }
      }
      for (const [k, ref] of Object.entries(outputs)) {
        artifactMap[`${step.id}.${k}`] = ref;
      }

      // Optional warm microVM/Sandbox snapshot hook if driver advertises sandbox.snapshot
      if (
        sandboxDriver.snapshot &&
        sandboxDriver.handshake.capabilities.includes("sandbox.snapshot")
      ) {
        try {
          const snapRef = await sandboxDriver.snapshot(handle);
          outputs["__snapshot"] = snapRef;
          artifactMap[`${step.id}.__snapshot`] = snapRef;
        } catch {
          // Best-effort snapshot capture; do not fail a succeeded work step
        }
      }

      const uniqueOutputRefs = Array.from(
        new Map(Object.values(outputs).map((r) => [r.digest, r])).values(),
      );

      const proxyAfter = proxy?.getStats();
      const proxyRequests =
        proxyAfter && proxyBefore ? proxyAfter.requestCount - proxyBefore.requestCount : 0;
      const proxyMetered =
        Boolean(proxy) &&
        (proxyRequests > 0 || Boolean(ir.factory.config.workflow.budget?.enforceProxyMetering));
      const proxyInputTokens =
        proxyAfter && proxyBefore ? proxyAfter.inputTokens - proxyBefore.inputTokens : 0;
      const proxyOutputTokens =
        proxyAfter && proxyBefore ? proxyAfter.outputTokens - proxyBefore.outputTokens : 0;
      const proxyCostUsd =
        proxyAfter && proxyBefore ? proxyAfter.totalCostUsd - proxyBefore.totalCostUsd : 0;

      const trace: ExecutionTrace = {
        workerId: step.worker,
        model: (proxyMetered ? proxyAfter?.lastModel : undefined) ?? traceMeta?.model,
        promptHash: traceMeta?.promptHash,
        toolCalls: traceMeta?.toolCalls,
        exitCode: execResult.exitCode,
        stdoutTail: execResult.stdout.slice(-400),
        stderrTail: execResult.stderr.slice(-400),
      };

      const usage: UsageMetrics = {
        durationMs: execResult.durationMs,
        inputTokens: proxyMetered ? proxyInputTokens : traceMeta?.inputTokens,
        outputTokens: proxyMetered ? proxyOutputTokens : traceMeta?.outputTokens,
        costUsd: proxyMetered ? proxyCostUsd : (traceMeta?.costUsd ?? 0),
        metering: proxyMetered ? "control-plane-proxy" : "worker-reported",
      };

      const finishedAt = new Date().toISOString();
      this.store.recordStepExecution({
        id: execId,
        runId,
        stepId: step.id,
        stepKind: step.kind,
        iteration,
        status: "SUCCEEDED",
        inputs: stepInputs,
        outputs,
        trace,
        usage,
        startedAt,
        finishedAt,
      });

      const taskDigest = sha256Buffer(Buffer.from(JSON.stringify(task), "utf8"));

      // Sign in-toto agent-trace/v1 + SLSA provenance/v1 strictly in Control Plane
      const agentAtt = this.ledger.signAgentTrace(runId, step.id, uniqueOutputRefs, {
        runId,
        stepId: step.id,
        taskDigest,
        blueprintDigest: ir.pinnedDigests["blueprint"],
        sandboxImageDigest: ir.pinnedDigests[`sandbox:${step.sandbox}`],
        worker: {
          id: step.worker,
          model: trace.model,
          promptHash: trace.promptHash as Digest | undefined,
          iteration,
          exitCode: execResult.exitCode,
        },
        usage: {
          durationMs: usage.durationMs,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd,
          metering: usage.metering,
        },
      });
      this.store.recordAttestation(agentAtt);

      // Derive SLSA Build Level strictly from Control-Plane-verified runtime isolation (N6) —
      // NEVER from YAML config or self-declared third-party plugin capability strings.
      const iso = execResult.isolation;
      const verifiedRuntimeIsolation =
        isTrustedIsolatedDriver &&
        Boolean(iso?.verifiedAtRuntime && iso.readOnlyRootfs && iso.nonRootUser && iso.capsDropped);
      const slsaBuildLevel = !verifiedRuntimeIsolation
        ? 0
        : iso!.networkNone
          ? opts.isolatedSigner
            ? 3
            : 2
          : 1;

      const slsaAtt = this.ledger.signSlsaProvenance(runId, step.id, uniqueOutputRefs, {
        buildDefinition: {
          buildType: "https://factory.oss/workflow-step/v1",
          externalParameters: {
            factory: ir.factory.metadata.name,
            stepId: step.id,
            worker: step.worker,
            sandbox: step.sandbox,
          },
          resolvedDependencies: Object.entries(stepInputs).map(([name, ref]) => ({
            uri: ref.casUri,
            digest: { sha256: ref.digest.slice("sha256:".length), name },
          })),
        },
        runDetails: {
          builder: {
            id: `open-factory-control-plane/${this.ledger.keyId}`,
            slsaBuildLevel,
          },
          metadata: {
            invocationId: execId,
            startedOn: startedAt,
            finishedOn: finishedAt,
          },
        },
      });
      this.store.recordAttestation(slsaAtt);

      if (vulnSummary) {
        // Worker-produced scan files are untrusted claims, NEVER control-plane facts.
        // Sign under worker-claim/v1 so security gates do not confuse them with control-plane vuln-summary/v1.
        const claimAtt = this.ledger.signWorkerClaim(
          runId,
          step.id,
          uniqueOutputRefs,
          "vuln-summary",
          {
            scanner: vulnSummary.scanner ?? step.worker,
            criticalVulns: vulnSummary.criticalVulns,
            highVulns: vulnSummary.highVulns ?? 0,
            mediumVulns: vulnSummary.mediumVulns ?? 0,
            lowVulns: vulnSummary.lowVulns ?? 0,
          },
        );
        this.store.recordAttestation(claimAtt);
      }

      opts.onEvent?.({
        type: "step:succeeded",
        runId,
        stepId: step.id,
        iteration,
        message: `Work step "${step.id}" produced ${uniqueOutputRefs.length} artifact(s) in ${usage.durationMs}ms`,
      });

      return usage.costUsd ?? 0;
    } finally {
      await sandboxDriver.destroy(handle);
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async executeVerifyStep(
    runId: string,
    ir: CanonicalIR,
    step: VerifyStep,
    iteration: number,
    artifactMap: Record<string, ArtifactRef>,
    signal: AbortSignal,
    opts: RunOptions,
    workspaceRootOverride?: string,
  ): Promise<{ passed: boolean; passRate: number; sanitizedFeedback: string }> {
    const verifierDriver =
      this.plugins.verifiers.get(step.verifier) ?? this.plugins.verifiers.get("default");
    if (!verifierDriver) {
      throw new Error(`No VerifierDriver registered for "${step.verifier}"`);
    }

    const stepInputs = this.resolveStepInputs(step.inputs, artifactMap);
    const startedAt = new Date().toISOString();
    const execId = `${runId}:${step.id}:${iteration}`;
    const tmpDir = path.join(os.tmpdir(), "open-factory", runId, `verify-${step.id}-${iteration}`);
    const artifactPaths = await this.cas.materializeInputs(stepInputs, tmpDir);

    const effectiveWorkspaceRoot = workspaceRootOverride ?? this.workspaceRoot;
    const resolvedHoldout =
      step.holdoutSuite.startsWith("./") || step.holdoutSuite.startsWith("../")
        ? path.resolve(effectiveWorkspaceRoot, step.holdoutSuite)
        : step.holdoutSuite;

    const handle = await verifierDriver.provision({
      runId,
      stepId: step.id,
      iteration,
      verifierName: step.verifier,
      holdoutSuite: resolvedHoldout,
      signal,
    });

    try {
      const timeoutMs = step.timeout ? parseDurationMs(step.timeout) : undefined;
      const requireIsolatedRuntime = opts.requireIsolatedRuntime ?? true;
      const evalResult = await verifierDriver.verify({
        handle,
        holdoutSuite: resolvedHoldout,
        candidateArtifacts: stepInputs,
        artifactPaths,
        timeoutMs,
        signal,
        allowHostExecution: opts.allowUnsafeLocal ?? !requireIsolatedRuntime,
      });

      const outputs: Record<string, ArtifactRef> = {};
      if (evalResult.reportOutputs) {
        for (const rep of evalResult.reportOutputs) {
          const ref = await this.cas.put(rep.name, rep.content, rep.mediaType);
          outputs[rep.name] = ref;
          artifactMap[`${step.id}.${rep.name}`] = ref;
        }
      }

      const finishedAt = new Date().toISOString();
      this.store.recordStepExecution({
        id: execId,
        runId,
        stepId: step.id,
        stepKind: step.kind,
        iteration,
        status: evalResult.passed ? "SUCCEEDED" : "RETRYING",
        inputs: stepInputs,
        outputs,
        feedback: evalResult.sanitizedFeedback,
        startedAt,
        finishedAt,
      });

      const subjectRefs = Object.values(stepInputs);
      const evalAtt = this.ledger.signEvalSummary(runId, step.id, subjectRefs, {
        runId,
        stepId: step.id,
        verifier: step.verifier,
        holdoutSuite: step.holdoutSuite,
        iteration,
        passed: evalResult.passed,
        passRate: evalResult.passRate,
        isolated: evalResult.isolated,
        verificationModel: evalResult.verificationModel,
        metrics: evalResult.metrics,
      });
      this.store.recordAttestation(evalAtt);

      if (evalResult.passed) {
        opts.onEvent?.({
          type: "step:succeeded",
          runId,
          stepId: step.id,
          iteration,
          message: `Verifier "${step.verifier}" passed (passRate=${evalResult.passRate})`,
        });
      }

      return {
        passed: evalResult.passed,
        passRate: evalResult.passRate,
        sanitizedFeedback: evalResult.sanitizedFeedback,
      };
    } finally {
      await verifierDriver.teardown(handle);
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async executeApproveStep(
    runId: string,
    step: ApproveStep,
    iteration: number,
    artifactMap: Record<string, ArtifactRef>,
    signal: AbortSignal,
    opts: RunOptions,
  ): Promise<{ awaitingHuman: boolean; resumeToken?: string }> {
    const effectiveTarget = opts.channelOverride ?? step.worker;
    const stepInputs = this.resolveStepInputs(step.inputs, artifactMap);
    const startedAt = new Date().toISOString();
    const execId = `${runId}:${step.id}:${iteration}`;

    // 1. Prefer a registered HumanChannel SPI plugin if present
    const channel = this.plugins.channels?.get(effectiveTarget);
    if (channel) {
      const token = generateResumeToken("approve");
      const seenDigests = new Set<string>();
      const previews: HumanArtifactPreview[] = [];
      for (const ref of Object.values(stepInputs)) {
        if (seenDigests.has(ref.digest)) continue;
        if (ref.name === "task.json" || ref.name === "repo.bundle") continue;
        seenDigests.add(ref.digest);
        const localPath = this.cas.resolveLocalPath(ref);
        let preview: string | undefined;
        try {
          const text = await readFile(localPath, "utf8");
          preview = text.length > 2500 ? `${text.slice(0, 2500)}\n…` : text;
        } catch {
          // binary or remote artifact
        }
        previews.push({ name: ref.name, digest: ref.digest, localPath, preview });
      }

      const startMs = Date.now();
      await channel.present(
        {
          runId,
          stepId: step.id,
          resumeToken: token,
          prompt: step.prompt,
          canRevise: Boolean(step.onReject?.loopTo),
          loopTo: step.onReject?.loopTo,
          artifacts: previews,
        },
        signal,
      );

      this.store.recordStepExecution({
        id: execId,
        runId,
        stepId: step.id,
        stepKind: step.kind,
        iteration,
        status: "AWAITING_HUMAN",
        inputs: stepInputs,
        outputs: {},
        trace: { workerId: `channel:${effectiveTarget}`, exitCode: 0 },
        usage: { durationMs: Date.now() - startMs, metering: "worker-reported" },
        startedAt,
      });
      return { awaitingHuman: true, resumeToken: token };
    }

    // 2. Fallback to WorkerDriver (manual-approval, slack-approval, or JSON-RPC worker)
    const workerDriver = this.plugins.workers.get(effectiveTarget);
    if (!workerDriver) {
      throw new Error(`No HumanChannel or WorkerDriver registered for "${effectiveTarget}"`);
    }

    const result = await workerDriver.execute({
      runId,
      stepId: step.id,
      workerRef: effectiveTarget,
      prompt: step.prompt,
      inputs: stepInputs,
      context: {
        iteration,
        canRevise: Boolean(step.onReject?.loopTo),
        ...(step.onReject?.loopTo ? { loopTo: step.onReject.loopTo } : {}),
      },
      signal,
    });

    if (result.outcome === "AWAITING_HUMAN") {
      const token = result.resumeToken ?? generateResumeToken("resume");
      this.store.recordStepExecution({
        id: execId,
        runId,
        stepId: step.id,
        stepKind: step.kind,
        iteration,
        status: "AWAITING_HUMAN",
        inputs: stepInputs,
        outputs: {},
        trace: result.trace,
        usage: result.usage,
        startedAt,
      });
      return { awaitingHuman: true, resumeToken: token };
    }

    if (result.outcome !== "COMPLETED") {
      throw new Error(`Approve step "${step.id}" failed with outcome ${result.outcome}`);
    }

    this.store.recordStepExecution({
      id: execId,
      runId,
      stepId: step.id,
      stepKind: step.kind,
      iteration,
      status: "SUCCEEDED",
      inputs: stepInputs,
      outputs: {},
      trace: result.trace,
      usage: result.usage,
      startedAt,
      finishedAt: new Date().toISOString(),
    });

    opts.onEvent?.({
      type: "step:succeeded",
      runId,
      stepId: step.id,
      iteration,
      message: `Approve step "${step.id}" approved`,
    });

    return { awaitingHuman: false };
  }

  /**
   * Composable Sub-Factory Node (`kind: "factory"`).
   * Invokes a local or `oci://` published factory under the parent's shared Control Plane,
   * CAS, Proxy spend cap, AbortSignal, and rolled-up cryptographic Ledger.
   */
  private async executeFactoryStep(
    runId: string,
    task: Task,
    step: FactoryStep,
    iteration: number,
    parentArtifactMap: Record<string, ArtifactRef>,
    signal: AbortSignal,
    opts: RunOptions,
    proxy: LlmCredentialProxy | undefined,
    parentWorkspaceRoot: string,
    depth: number,
  ): Promise<number> {
    if (depth >= MAX_SUBFACTORY_DEPTH) {
      throw new Error(
        `Sub-factory recursion depth limit (${MAX_SUBFACTORY_DEPTH}) exceeded at step "${step.id}" (${step.uses})`,
      );
    }
    if (!this.subFactoryResolver) {
      throw new Error(
        `Sub-factory step "${step.id}" (${step.uses}) requires a subFactoryResolver configured on WorkflowEngine`,
      );
    }

    const startedAt = new Date().toISOString();
    const execId = `${runId}:${step.id}:${iteration}`;
    const stepInputs = this.resolveStepInputs(step.inputs, parentArtifactMap);

    const { ir: childIr, workspaceRoot: childWorkspaceRoot } = await this.subFactoryResolver(
      step.uses,
      parentWorkspaceRoot,
    );

    const childArtifacts: Record<string, ArtifactRef> = {};
    if (parentArtifactMap["task"]) childArtifacts["task"] = parentArtifactMap["task"];
    if (parentArtifactMap["repo"]) {
      childArtifacts["repo"] = parentArtifactMap["repo"];
      childArtifacts["repo.bundle"] = parentArtifactMap["repo"];
    }
    for (const inputKey of step.inputs) {
      const ref = parentArtifactMap[inputKey];
      if (!ref) continue;
      const shortKey = inputKey.includes(".") ? inputKey.split(".").pop()! : inputKey;
      childArtifacts[inputKey] = ref;
      childArtifacts[shortKey] = ref;
      childArtifacts[ref.name] = ref;
    }

    const childSteps = childIr.factory.config.workflow.steps;
    const childIters = new Map<string, number>();
    let childCostUsd = 0;
    let childFeedback: string | undefined;
    let cIdx = 0;

    while (cIdx < childSteps.length) {
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error(`Sub-factory "${step.id}" aborted due to parent budget/signal`);
      }

      const rawChild = childSteps[cIdx]!;
      const namespacedId = `${step.id}/${rawChild.id}`;
      const cIter = (childIters.get(rawChild.id) ?? 0) + 1;
      childIters.set(rawChild.id, cIter);

      if (rawChild.kind === "work") {
        const namespacedWork: WorkStep = { ...rawChild, id: namespacedId };
        const cost = await this.executeWorkStep(
          runId,
          childIr,
          task,
          namespacedWork,
          cIter,
          childArtifacts,
          childFeedback,
          signal,
          opts,
          proxy,
        );
        childFeedback = undefined;
        childCostUsd += cost;
        // Mirror outputs under both rawChild.id.<out> and bare <out> for downstream child steps
        for (const out of rawChild.outputs) {
          const ref = childArtifacts[`${namespacedId}.${out}`] ?? childArtifacts[out];
          if (ref) {
            childArtifacts[`${rawChild.id}.${out}`] = ref;
            childArtifacts[out] = ref;
          }
        }
        cIdx += 1;
      } else if (rawChild.kind === "verify") {
        const namespacedVerify: VerifyStep = { ...rawChild, id: namespacedId };
        const outcome = await this.executeVerifyStep(
          runId,
          childIr,
          namespacedVerify,
          cIter,
          childArtifacts,
          signal,
          opts,
          childWorkspaceRoot,
        );
        if (outcome.passed) {
          cIdx += 1;
        } else if (rawChild.onFailure && cIter < rawChild.onFailure.maxIterations) {
          const loopIdx = childSteps.findIndex((s) => s.id === rawChild.onFailure!.loopTo);
          childFeedback = outcome.sanitizedFeedback;
          cIdx = loopIdx >= 0 ? loopIdx : childSteps.length;
        } else {
          throw new Error(
            `Sub-factory "${step.id}" verification step "${rawChild.id}" failed: ${outcome.sanitizedFeedback}`,
          );
        }
      } else if (rawChild.kind === "approve") {
        const namespacedApprove: ApproveStep = { ...rawChild, id: namespacedId };
        const outcome = await this.executeApproveStep(
          runId,
          namespacedApprove,
          cIter,
          childArtifacts,
          signal,
          opts,
        );
        if (outcome.awaitingHuman) {
          throw new Error(
            `Sub-factory "${step.id}" paused at approve step "${rawChild.id}". Place human approve checkpoints in the top-level workflow to support pause/resume.`,
          );
        }
        cIdx += 1;
      } else if (rawChild.kind === "factory") {
        const nestedCost = await this.executeFactoryStep(
          runId,
          task,
          { ...rawChild, id: namespacedId },
          cIter,
          childArtifacts,
          signal,
          opts,
          proxy,
          childWorkspaceRoot,
          depth + 1,
        );
        childCostUsd += nestedCost;
        for (const out of rawChild.outputs) {
          const ref = childArtifacts[`${namespacedId}.${out}`] ?? childArtifacts[out];
          if (ref) {
            childArtifacts[`${rawChild.id}.${out}`] = ref;
            childArtifacts[out] = ref;
          }
        }
        cIdx += 1;
      }
    }

    // Export declared outputs from child back into parent artifactMap
    const exportedOutputs: Record<string, ArtifactRef> = {};
    for (const declared of step.outputs) {
      const ref =
        childArtifacts[declared] ??
        Object.entries(childArtifacts).find(([k]) => k.endsWith(`.${declared}`))?.[1];
      if (ref) {
        exportedOutputs[declared] = ref;
        parentArtifactMap[`${step.id}.${declared}`] = ref;
        parentArtifactMap[declared] = ref;
      }
    }

    this.store.recordStepExecution({
      id: execId,
      runId,
      stepId: step.id,
      stepKind: step.kind,
      iteration,
      status: "SUCCEEDED",
      inputs: stepInputs,
      outputs: exportedOutputs,
      usage: {
        durationMs: Date.now() - Date.parse(startedAt),
        costUsd: childCostUsd,
        metering: proxy ? "control-plane-proxy" : "worker-reported",
      },
      startedAt,
      finishedAt: new Date().toISOString(),
    });

    opts.onEvent?.({
      type: "step:succeeded",
      runId,
      stepId: step.id,
      iteration,
      message: `Sub-factory "${step.id}" (${childIr.factory.metadata.name}) exported ${Object.keys(exportedOutputs).length} artifact(s)`,
    });

    return childCostUsd;
  }

  private resolveStepInputs(
    inputRefs: string[],
    artifactMap: Record<string, ArtifactRef>,
  ): Record<string, ArtifactRef> {
    const resolved: Record<string, ArtifactRef> = {};
    for (const key of inputRefs) {
      const ref = artifactMap[key];
      if (ref) {
        resolved[ref.name] = ref;
      }
    }
    return resolved;
  }

  private async readOptionalJson<T>(filePath: string): Promise<T | undefined> {
    try {
      const raw = await readFile(filePath, "utf8");
      return JSON.parse(raw) as T;
    } catch {
      return undefined;
    }
  }

  private async failBudget(
    runId: string,
    factoryName: string,
    hooks: CanonicalIR["factory"]["config"]["hooks"],
    artifactMap: Record<string, ArtifactRef>,
    message: string,
    opts: RunOptions,
  ): Promise<RunSummary> {
    this.store.updateRun(runId, {
      status: "BUDGET_EXCEEDED",
      finishedAt: new Date().toISOString(),
      errorMessage: message,
    });
    await this.hookRunner
      .fire(hooks, "onFailure", {
        runId,
        factoryName,
        status: "BUDGET_EXCEEDED",
        error: message,
      })
      .catch(() => undefined);
    await this.hookRunner
      .fire(hooks, "afterRun", {
        runId,
        factoryName,
        status: "BUDGET_EXCEEDED",
        error: message,
      })
      .catch(() => undefined);
    opts.onEvent?.({ type: "run:finished", runId, message });
    return this.buildSummary(runId, artifactMap, "SKIPPED");
  }

  private buildSummary(
    runId: string,
    artifacts: Record<string, ArtifactRef>,
    gateVerdict: RunSummary["gateVerdict"],
  ): RunSummary {
    const run = this.store.getRun(runId)!;
    const attestations = this.store.getAttestations(runId);
    const pubs = this.store.getPublications(runId);
    return {
      run,
      artifacts,
      attestationCount: attestations.length,
      gateVerdict,
      publications: pubs.map((p) => ({
        publisherName: p.publisherName,
        publishId: p.result.publishId,
        url: p.result.url,
      })),
    };
  }
}
