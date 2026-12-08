import { randomUUID } from "node:crypto";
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
  type PublisherDriver,
  type SandboxDriver,
  type Task,
  type UsageMetrics,
  type VerifierDriver,
  type VerifyStep,
  type WorkerDriver,
  type WorkStep,
} from "@open-factory/spec";
import { LocalArtifactRouter, sha256Buffer } from "./cas.js";
import { GateBroker } from "./gate.js";
import { LedgerSigner } from "./ledger.js";
import { snapshotRepoToCas } from "./repo.js";
import { ControlPlaneStore, type RunRecord } from "./store.js";

export interface ControlPlanePlugins {
  sandboxes: Map<string, SandboxDriver>;
  workers: Map<string, WorkerDriver>;
  verifiers: Map<string, VerifierDriver>;
  publishers: Map<string, PublisherDriver>;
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
}

export interface RunSummary {
  run: RunRecord;
  artifacts: Record<string, ArtifactRef>;
  attestationCount: number;
  gateVerdict: "ALLOW" | "DENY" | "ESCALATE_HUMAN" | "SKIPPED";
  publications: Array<{ publisherName: string; publishId: string; url?: string }>;
}

export class WorkflowEngine {
  readonly store: ControlPlaneStore;
  readonly cas: LocalArtifactRouter;
  readonly ledger: LedgerSigner;
  readonly gateBroker: GateBroker;
  readonly plugins: ControlPlanePlugins;
  private readonly workspaceRoot: string;

  constructor(params: {
    stateDir: string;
    workspaceRoot?: string;
    store?: ControlPlaneStore;
    cas?: LocalArtifactRouter;
    ledger?: LedgerSigner;
    gateBroker?: GateBroker;
    plugins: ControlPlanePlugins;
  }) {
    this.workspaceRoot = params.workspaceRoot ?? process.cwd();
    this.store = params.store ?? new ControlPlaneStore(path.join(params.stateDir, "control-plane.db"));
    this.cas = params.cas ?? new LocalArtifactRouter(params.stateDir);
    this.ledger = params.ledger ?? LedgerSigner.loadOrCreate(path.join(params.stateDir, "keys"));
    this.gateBroker = params.gateBroker ?? new GateBroker();
    this.plugins = params.plugins;
  }

  async run(ir: CanonicalIR, task: Task, opts: RunOptions = {}): Promise<RunSummary> {
    const runId = `run_${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();

    this.store.createRun({
      id: runId,
      factoryName: ir.factory.metadata.name,
      task,
      ir,
      status: "RUNNING",
      totalCostUsd: 0,
      startedAt: now,
    });

    const taskRef = await this.cas.put(
      "task.json",
      JSON.stringify(task, null, 2),
      "application/json",
    );

    const artifactMap: Record<string, ArtifactRef> = {
      task: taskRef,
    };

    const effectiveRepoPath =
      opts.repoPath ??
      (typeof task.payload.repoPath === "string"
        ? path.resolve(this.workspaceRoot, task.payload.repoPath)
        : undefined);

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
      message: `Started workflow "${ir.factory.metadata.name}" for task "${task.title}"`,
    });

    return this.executeFromIndex(runId, ir, task, artifactMap, 0, {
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
    opts: RunOptions = {},
  ): Promise<RunSummary> {
    const run = this.store.getRun(runId);
    if (!run) throw new Error(`Run "${runId}" not found`);
    if (run.status !== "AWAITING_HUMAN") {
      throw new Error(`Run "${runId}" is not awaiting human approval (status=${run.status})`);
    }
    if (run.resumeToken !== resumeToken) {
      throw new Error(`Invalid resume token for run "${runId}"`);
    }

    const steps = run.ir.factory.config.workflow.steps;
    const currentIdx = steps.findIndex((s) => s.id === run.currentStepId);
    if (currentIdx < 0) {
      throw new Error(`Paused step "${run.currentStepId}" not found`);
    }

    if (!approved) {
      this.store.updateRun(runId, {
        status: "FAILED",
        finishedAt: new Date().toISOString(),
        errorMessage: `Human approval rejected at step "${run.currentStepId}"`,
      });
      return this.buildSummary(runId, {}, "SKIPPED");
    }

    // Reconstruct artifact map from prior completed steps
    const taskRef = await this.cas.put(
      "task.json",
      JSON.stringify(run.task, null, 2),
      "application/json",
    );
    const artifactMap: Record<string, ArtifactRef> = { task: taskRef };
    for (const exec of this.store.getStepExecutions(runId)) {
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

    this.store.updateRun(runId, { status: "RUNNING", resumeToken: undefined });
    return this.executeFromIndex(runId, run.ir, run.task, artifactMap, currentIdx + 1, opts);
  }

  private async executeFromIndex(
    runId: string,
    ir: CanonicalIR,
    task: Task,
    artifactMap: Record<string, ArtifactRef>,
    startIndex: number,
    opts: RunOptions,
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

    const stepIterations = new Map<string, number>();
    let totalCostUsd = this.store.getRun(runId)?.totalCostUsd ?? 0;
    let pendingFeedback: string | undefined;

    try {
      let idx = startIndex;
      while (idx < steps.length) {
        if (abortController.signal.aborted) {
          return this.failBudget(runId, artifactMap, `Workflow exceeded maxDuration (${budget?.maxDuration})`, opts);
        }
        if (maxCostUsd !== undefined && totalCostUsd > maxCostUsd) {
          return this.failBudget(
            runId,
            artifactMap,
            `Advisory cost $${totalCostUsd.toFixed(2)} exceeded maxCostUsd $${maxCostUsd.toFixed(2)}`,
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
          );
          pendingFeedback = undefined;
          totalCostUsd += stepCost;
          this.store.updateRun(runId, { totalCostUsd });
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
            idx = loopIdx;
          } else {
            const reason = `Verification step "${step.id}" failed after ${iteration} attempt(s): ${outcome.sanitizedFeedback}`;
            this.store.updateRun(runId, {
              status: "FAILED",
              finishedAt: new Date().toISOString(),
              errorMessage: reason,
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
            opts.onEvent?.({
              type: "step:awaiting-human",
              runId,
              stepId: step.id,
              message: `Workflow paused at zero compute awaiting approval (token=${outcome.resumeToken})`,
            });
            return this.buildSummary(runId, artifactMap, "SKIPPED");
          }
          idx += 1;
        }

        if (maxDurationMs && Date.now() - runStartMs > maxDurationMs) {
          return this.failBudget(runId, artifactMap, `Workflow exceeded maxDuration (${budget?.maxDuration})`, opts);
        }
        if (maxCostUsd !== undefined && totalCostUsd > maxCostUsd) {
          return this.failBudget(
            runId,
            artifactMap,
            `Advisory cost $${totalCostUsd.toFixed(2)} exceeded maxCostUsd $${maxCostUsd.toFixed(2)}`,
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
        const gateEval = await this.gateBroker.evaluateForPublisher({
          gates: ir.gates,
          requiredGateNames: pub.requireGates,
          factoryLabels: ir.factory.metadata.labels,
          publisherName: pub.name,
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
          this.store.updateRun(runId, {
            status: gateEval.verdict === "ESCALATE_HUMAN" ? "AWAITING_HUMAN" : "GATE_DENIED",
            finishedAt: new Date().toISOString(),
            errorMessage: `Gate ${gateEval.verdict} for publisher "${pub.name}": ${violationText}`,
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

      opts.onEvent?.({
        type: "run:finished",
        runId,
        message: `Workflow "${ir.factory.metadata.name}" succeeded`,
      });

      return this.buildSummary(runId, artifactMap, overallVerdict);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isBudget = abortController.signal.aborted;
      this.store.updateRun(runId, {
        status: isBudget ? "BUDGET_EXCEEDED" : "FAILED",
        finishedAt: new Date().toISOString(),
        errorMessage: msg,
      });
      opts.onEvent?.({ type: "run:finished", runId, message: `Run failed: ${msg}` });
      return this.buildSummary(runId, artifactMap, "SKIPPED");
    } finally {
      if (durationTimer) clearTimeout(durationTimer);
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
  ): Promise<number> {
    const sandboxCfg = ir.factory.config.sandboxes[step.sandbox];
    if (!sandboxCfg) {
      throw new Error(`Sandbox "${step.sandbox}" not found in config.sandboxes`);
    }
    const sandboxDriver = this.plugins.sandboxes.get(sandboxCfg.driver);
    if (!sandboxDriver) {
      throw new Error(`No SandboxDriver registered for driver "${sandboxCfg.driver}"`);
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
      const timeoutMs = step.timeout ? parseDurationMs(step.timeout) : undefined;
      const execResult = await sandboxDriver.exec({
        handle,
        workerRef: step.worker,
        command: step.command,
        inputDir,
        outputDir,
        env: {
          ...sandboxCfg.env,
          FACTORY_RUN_ID: runId,
          FACTORY_STEP_ID: step.id,
          FACTORY_ITERATION: String(iteration),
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

      const uniqueOutputRefs = Array.from(
        new Map(Object.values(outputs).map((r) => [r.digest, r])).values(),
      );

      const trace: ExecutionTrace = {
        workerId: step.worker,
        model: traceMeta?.model,
        promptHash: traceMeta?.promptHash,
        toolCalls: traceMeta?.toolCalls,
        exitCode: execResult.exitCode,
        stdoutTail: execResult.stdout.slice(-400),
        stderrTail: execResult.stderr.slice(-400),
      };

      const usage: UsageMetrics = {
        durationMs: execResult.durationMs,
        inputTokens: traceMeta?.inputTokens,
        outputTokens: traceMeta?.outputTokens,
        costUsd: traceMeta?.costUsd ?? 0,
        metering: "worker-reported",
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
          metering: "worker-reported",
        },
      });
      this.store.recordAttestation(agentAtt);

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
            slsaBuildLevel: sandboxCfg.egress === "deny-all" ? 3 : 2,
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
        const vulnAtt = this.ledger.signVulnSummary(runId, step.id, uniqueOutputRefs, {
          runId,
          stepId: step.id,
          scanner: vulnSummary.scanner ?? step.worker,
          criticalVulns: vulnSummary.criticalVulns,
          highVulns: vulnSummary.highVulns ?? 0,
          mediumVulns: vulnSummary.mediumVulns ?? 0,
          lowVulns: vulnSummary.lowVulns ?? 0,
        });
        this.store.recordAttestation(vulnAtt);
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

    const resolvedHoldout =
      step.holdoutSuite.startsWith("./") || step.holdoutSuite.startsWith("../")
        ? path.resolve(this.workspaceRoot, step.holdoutSuite)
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
      const evalResult = await verifierDriver.verify({
        handle,
        holdoutSuite: resolvedHoldout,
        candidateArtifacts: stepInputs,
        artifactPaths,
        timeoutMs,
        signal,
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
    const workerDriver = this.plugins.workers.get(step.worker);
    if (!workerDriver) {
      throw new Error(`No external WorkerDriver registered for "${step.worker}"`);
    }

    const stepInputs = this.resolveStepInputs(step.inputs, artifactMap);
    const startedAt = new Date().toISOString();
    const execId = `${runId}:${step.id}:${iteration}`;

    const result = await workerDriver.execute({
      runId,
      stepId: step.id,
      workerRef: step.worker,
      prompt: step.prompt,
      inputs: stepInputs,
      context: { iteration },
      signal,
    });

    if (result.outcome === "AWAITING_HUMAN") {
      const token = result.resumeToken ?? `resume_${randomUUID().slice(0, 12)}`;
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

  private failBudget(
    runId: string,
    artifactMap: Record<string, ArtifactRef>,
    message: string,
    opts: RunOptions,
  ): RunSummary {
    this.store.updateRun(runId, {
      status: "BUDGET_EXCEEDED",
      finishedAt: new Date().toISOString(),
      errorMessage: message,
    });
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
