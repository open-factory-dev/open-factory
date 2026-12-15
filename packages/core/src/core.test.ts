import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  API_VERSION,
  PREDICATE_TYPES,
  SPI_VERSION,
  type CanonicalIR,
  type GateManifest,
  type PublisherDriver,
  type SandboxDriver,
  type Task,
  type VerifierDriver,
  type WorkerDriver,
} from "@open-factory/spec";
import {
  GateBroker,
  LedgerSigner,
  LocalArtifactRouter,
  WorkflowEngine,
} from "./index.js";

test("LocalArtifactRouter detects CAS tampering via sha256 verification", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "open-factory-cas-test-"));
  try {
    const cas = new LocalArtifactRouter(dir);
    const ref = await cas.put("patch.json", '{"ok":true}', "application/json");
    const content = await cas.get(ref);
    assert.equal(content.toString("utf8"), '{"ok":true}');

    // Corrupt blob on disk
    await writeFile(cas.resolveLocalPath(ref), '{"ok":false}', "utf8");
    await assert.rejects(() => cas.get(ref), /CAS integrity violation/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("LedgerSigner + GateBroker fail closed on tampered attestation signatures", async () => {
  const signer = new LedgerSigner();
  const broker = new GateBroker();

  const att = signer.signEvalSummary(
    "run_1",
    "verify",
    [
      {
        name: "bundle.json",
        digest: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
        mediaType: "application/json",
        casUri: "file:///tmp/x",
      },
    ],
    {
      runId: "run_1",
      stepId: "verify",
      verifier: "testcontainers",
      holdoutSuite: "./holdout.mjs",
      iteration: 1,
      passed: true,
      passRate: 1.0,
      metrics: {},
    },
  );

  assert.equal(signer.verifyAttestation(att), true);

  const gate: GateManifest = {
    apiVersion: API_VERSION,
    kind: "Gate",
    metadata: { name: "eval-gate", labels: {} },
    spec: {
      selector: { matchLabels: { compliance: "pci-dss" } },
      engine: "builtin",
      requiredPredicates: [PREDICATE_TYPES.EVAL_SUMMARY_V1],
      rules: [
        {
          id: "pass-rate",
          field: "ledger.summaries.eval.passRate",
          op: ">=",
          value: 0.99,
          message: "Pass rate must be >= 99%",
          onFail: "DENY",
        },
      ],
    },
  };

  // Valid signature -> ALLOW
  const validView = signer.buildSummaryView("run_1", [att]);
  const allowRes = await broker.evaluateForPublisher({
    gates: [gate],
    requiredGateNames: ["eval-gate"],
    factoryLabels: { compliance: "pci-dss" },
    publisherName: "github-pr",
    ledger: validView,
  });
  assert.equal(allowRes.verdict, "ALLOW");

  // Tamper with predicate payload after signing -> DENY fail-closed
  const tampered = structuredClone(att);
  (tampered.statement.predicate as Record<string, unknown>).passRate = 0.5;
  assert.equal(signer.verifyAttestation(tampered), false);

  const tamperedView = signer.buildSummaryView("run_1", [tampered]);
  const denyRes = await broker.evaluateForPublisher({
    gates: [gate],
    requiredGateNames: ["eval-gate"],
    factoryLabels: { compliance: "pci-dss" },
    publisherName: "github-pr",
    ledger: tamperedView,
  });
  assert.equal(denyRes.verdict, "DENY");
  assert.equal(denyRes.results[0]?.decision.violations[0]?.ruleId, "completeness.invalid-signature");
});

test("WorkflowEngine runs bounded repair loop, gates, publishes, and supports mid-workflow replay & human pause/resume", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "open-factory-engine-test-"));
  let implementRuns = 0;
  let verifyRuns = 0;
  let publishedCount = 0;

  const mockSandbox: SandboxDriver = {
    handshake: { spiVersion: SPI_VERSION, name: "mock-sbx", capabilities: [] },
    async create(req) {
      return { id: `sbx-${req.stepId}-${req.iteration}`, driver: "mock-sbx", image: "mock:1", workDir: stateDir };
    },
    async exec(req) {
      implementRuns += 1;
      const iter = Number(req.env?.FACTORY_ITERATION ?? "1");
      await writeFile(
        path.join(req.outputDir, "patch.json"),
        JSON.stringify({ fixed: iter >= 2 }),
        "utf8",
      );
      await writeFile(
        path.join(req.outputDir, "trace.json"),
        JSON.stringify({ model: "test-llm", costUsd: 0.25 }),
        "utf8",
      );
      return { exitCode: 0, durationMs: 25, stdout: "ok", stderr: "" };
    },
    async destroy() {},
  };

  const mockVerifier: VerifierDriver = {
    handshake: { spiVersion: SPI_VERSION, name: "mock-ver", capabilities: [] },
    async provision(req) {
      return { id: `ver-${req.iteration}`, driver: "mock-ver", workDir: stateDir };
    },
    async verify(req) {
      verifyRuns += 1;
      const patchPath = req.artifactPaths["patch.json"]!;
      const patch = JSON.parse(await (await import("node:fs/promises")).readFile(patchPath, "utf8"));
      return {
        passed: Boolean(patch.fixed),
        passRate: patch.fixed ? 1.0 : 0.0,
        metrics: { checks: 1 },
        sanitizedFeedback: patch.fixed ? "ok" : "needs fixed=true",
      };
    },
    async teardown() {},
  };

  const mockApprover: WorkerDriver = {
    handshake: { spiVersion: SPI_VERSION, name: "human-approver", capabilities: [] },
    async execute() {
      return {
        outcome: "AWAITING_HUMAN",
        outputs: [],
        trace: { workerId: "human-approver", exitCode: 0 },
        usage: { durationMs: 5, metering: "worker-reported" },
        resumeToken: "tok_human_123",
      };
    },
  };

  const mockPublisher: PublisherDriver = {
    handshake: { spiVersion: SPI_VERSION, name: "mock-pub", capabilities: [] },
    async publish(req) {
      publishedCount += 1;
      return {
        publishId: `pub-${req.runId}`,
        url: `https://example.test/pr/${req.runId}`,
        summary: "Published mock PR",
      };
    },
  };

  const ir: CanonicalIR = {
    irVersion: "v1alpha1",
    factory: {
      apiVersion: API_VERSION,
      kind: "Factory",
      metadata: { name: "test-factory", labels: { compliance: "pci-dss" } },
      config: {
        sandboxes: {
          agent: { driver: "mock-sbx", image: "mock:1", egress: "deny-all" },
        },
        workflow: {
          budget: { maxDuration: "1m", maxCostUsd: 5.0 },
          steps: [
            {
              id: "implement",
              kind: "work",
              sandbox: "agent",
              worker: "mock-agent",
              inputs: ["task"],
              outputs: ["patch"],
            },
            {
              id: "grade",
              kind: "verify",
              verifier: "mock-ver",
              holdoutSuite: "mock-holdout",
              inputs: ["implement.patch"],
              outputs: [],
              onFailure: { loopTo: "implement", maxIterations: 3 },
            },
            {
              id: "approval",
              kind: "approve",
              worker: "human-approver",
              inputs: ["implement.patch"],
              prompt: "Approve PR?",
            },
          ],
        },
        triggers: [],
        publishers: [
          { name: "pr", driver: "mock-pub", requireGates: ["eval-pass"] },
        ],
      },
    },
    gates: [
      {
        apiVersion: API_VERSION,
        kind: "Gate",
        metadata: { name: "eval-pass", labels: {} },
        spec: {
          selector: { matchLabels: { compliance: "pci-dss" } },
          engine: "builtin",
          requiredPredicates: [PREDICATE_TYPES.EVAL_SUMMARY_V1, PREDICATE_TYPES.SLSA_PROVENANCE_V1],
          rules: [
            {
              id: "pass-rate",
              field: "ledger.summaries.eval.passRate",
              op: ">=",
              value: 1.0,
              message: "Holdout must pass 100%",
              onFail: "DENY",
            },
          ],
        },
      },
    ],
    pinnedDigests: {},
  };

  const task: Task = {
    id: "t-1",
    type: "cve",
    title: "Fix CVE",
    payload: {},
  };

  const engine = new WorkflowEngine({
    stateDir,
    plugins: {
      sandboxes: new Map([["mock-sbx", mockSandbox]]),
      workers: new Map([["human-approver", mockApprover]]),
      verifiers: new Map([["mock-ver", mockVerifier]]),
      publishers: new Map([["mock-pub", mockPublisher]]),
    },
  });

  try {
    // 1. Run -> loops implement->grade twice, then pauses at zero-cost AWAITING_HUMAN
    const paused = await engine.run(ir, task, { allowUnsafeLocal: true });
    assert.equal(paused.run.status, "AWAITING_HUMAN");
    assert.equal(paused.run.resumeToken, "tok_human_123");
    assert.equal(implementRuns, 2);
    assert.equal(verifyRuns, 2);
    assert.equal(publishedCount, 0);

    // 2. Resume after human approval -> evaluates Gate -> publishes PR
    const completed = await engine.resume(paused.run.id, "tok_human_123", true, { allowUnsafeLocal: true });
    assert.equal(completed.run.status, "SUCCEEDED");
    assert.equal(completed.gateVerdict, "ALLOW");
    assert.equal(publishedCount, 1);

    // 3. Replay starting from `grade` -> reuses cached `implement.patch` (implementRuns stays 2!)
    const replayed = await engine.replay(completed.run.id, "grade", { allowUnsafeLocal: true });
    assert.equal(replayed.run.status, "AWAITING_HUMAN");
    assert.equal(implementRuns, 2, "Replay must NOT re-execute upstream 'implement' step");
    assert.equal(verifyRuns, 3);
  } finally {
    engine.store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});
