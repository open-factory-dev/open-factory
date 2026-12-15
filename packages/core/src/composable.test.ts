import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  SPI_VERSION,
  type CanonicalIR,
  type SandboxDriver,
  type Task,
  type WorkerDriver,
} from "@open-factory/spec";
import { WorkflowEngine } from "./engine.js";

function makeTask(id = "task-comp"): Task {
  return {
    id,
    type: "feature",
    title: "Composable & Revise Loop Test",
    description: "Test human revise loopback and nested sub-factories",
    payload: {},
    createdAt: new Date().toISOString(),
  };
}

describe("Human Checkpoint Revise Loopback (onReject.loopTo + --revise)", () => {
  it("loops back to upstream work node with human feedback.txt and succeeds on subsequent approval", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-revise-loop-"));
    const observedFeedbacks: string[] = [];
    let approveCount = 0;

    const sandbox: SandboxDriver = {
      handshake: { spiVersion: SPI_VERSION, name: "mock", capabilities: [] },
      async create(req) {
        return { id: `sbx_${req.stepId}_${req.iteration}`, driver: "mock", image: "mock", workDir: tmpDir };
      },
      async exec(req) {
        const fbPath = path.join(req.inputDir, "feedback.txt");
        const fb = existsSync(fbPath) ? await readFile(fbPath, "utf8") : "";
        observedFeedbacks.push(fb);
        await writeFile(
          path.join(req.outputDir, "spec.md"),
          fb ? `# Spec v2\nIncorporated: ${fb}\n` : "# Spec v1\n",
          "utf8",
        );
        return { exitCode: 0, durationMs: 5, stdout: "ok", stderr: "" };
      },
      async destroy() {},
    };

    const approver: WorkerDriver = {
      handshake: { spiVersion: SPI_VERSION, name: "slack-approval", capabilities: ["worker.async-human"] },
      async execute() {
        approveCount += 1;
        return {
          outcome: "AWAITING_HUMAN",
          resumeToken: `rev_tok_${approveCount}`,
          outputs: [],
          trace: { workerId: "slack-approval", exitCode: 0 },
          usage: { durationMs: 0, metering: "worker-reported" },
        };
      },
    };

    const engine = new WorkflowEngine({
      stateDir: path.join(tmpDir, ".factory"),
      workspaceRoot: tmpDir,
      plugins: {
        sandboxes: new Map([["mock", sandbox]]),
        workers: new Map([["slack-approval", approver]]),
        verifiers: new Map(),
        publishers: new Map(),
      },
    });

    const ir: CanonicalIR = {
      irVersion: "v1alpha1",
      pinnedDigests: {},
      gates: [],
      factory: {
        apiVersion: "factory.oss/v1alpha1",
        kind: "Factory",
        metadata: { name: "revise-loop-factory", labels: {} },
        config: {
          sandboxes: { s1: { driver: "mock", image: "mock", egress: "deny-all", env: {} } },
          workflow: {
            steps: [
              { id: "spec", kind: "work", sandbox: "s1", worker: "spec-agent", inputs: ["task"], outputs: ["spec"] },
              {
                id: "clarify",
                kind: "approve",
                worker: "slack-approval",
                inputs: ["task", "spec.spec"],
                onReject: { loopTo: "spec", maxIterations: 3 },
              },
            ],
          },
          triggers: [],
          publishers: [],
        },
      },
    };

    try {
      // 1. Initial run -> pauses at clarify (attempt #1)
      const first = await engine.run(ir, makeTask(), { allowUnsafeLocal: true });
      assert.equal(first.run.status, "AWAITING_HUMAN");
      assert.equal(first.run.resumeToken, "rev_tok_1");
      assert.deepEqual(observedFeedbacks, [""]);

      // 2. Human requests revision -> loops back to spec with feedback.txt, then pauses at clarify again
      const revised = await engine.resume(first.run.id, "rev_tok_1", false, {
        revise: true,
        feedback: "Add OAuth2 PKCE and rate limiting",
        allowUnsafeLocal: true,
      });
      assert.equal(revised.run.status, "AWAITING_HUMAN");
      assert.equal(revised.run.resumeToken, "rev_tok_2");
      assert.equal(observedFeedbacks.length, 2);
      assert.equal(observedFeedbacks[1], "Add OAuth2 PKCE and rate limiting");

      // 3. Human approves v2 -> SUCCEEDED
      const done = await engine.resume(first.run.id, "rev_tok_2", true, {
        responsePayload: { approvedBy: "lead" },
        allowUnsafeLocal: true,
      });
      assert.equal(done.run.status, "SUCCEEDED");
    } finally {
      engine.store.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Composable Sub-Factory Node (kind: factory)", () => {
  it("runs child factory under parent CAS & Ledger and bubbles outputs to parent downstream step", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-subfactory-"));
    let parentSawChildSpec = "";

    const sandbox: SandboxDriver = {
      handshake: { spiVersion: SPI_VERSION, name: "mock", capabilities: [] },
      async create(req) {
        return { id: `sbx_${req.stepId}`, driver: "mock", image: "mock", workDir: tmpDir };
      },
      async exec(req) {
        if (req.workerRef === "child-spec-worker") {
          await writeFile(path.join(req.outputDir, "spec.md"), "# Child Spec Output\n", "utf8");
        } else if (req.workerRef === "parent-code-worker") {
          parentSawChildSpec = await readFile(path.join(req.inputDir, "spec.md"), "utf8");
          await writeFile(path.join(req.outputDir, "changes.patch"), "+done\n", "utf8");
        }
        return { exitCode: 0, durationMs: 5, stdout: "ok", stderr: "" };
      },
      async destroy() {},
    };

    const childIr: CanonicalIR = {
      irVersion: "v1alpha1",
      pinnedDigests: {},
      gates: [],
      factory: {
        apiVersion: "factory.oss/v1alpha1",
        kind: "Factory",
        metadata: { name: "shared-spec-pack", labels: {} },
        config: {
          sandboxes: { s1: { driver: "mock", image: "mock", egress: "deny-all", env: {} } },
          workflow: {
            steps: [
              { id: "draft", kind: "work", sandbox: "s1", worker: "child-spec-worker", inputs: ["task"], outputs: ["spec"] },
            ],
          },
          triggers: [],
          publishers: [],
        },
      },
    };

    const engine = new WorkflowEngine({
      stateDir: path.join(tmpDir, ".factory"),
      workspaceRoot: tmpDir,
      plugins: {
        sandboxes: new Map([["mock", sandbox]]),
        workers: new Map(),
        verifiers: new Map(),
        publishers: new Map(),
      },
      subFactoryResolver: async (usesRef) => {
        if (usesRef === "oci://ghcr.io/alice/spec-pack:v1") {
          return { ir: childIr, workspaceRoot: tmpDir };
        }
        throw new Error(`Unknown sub-factory: ${usesRef}`);
      },
    });

    const parentIr: CanonicalIR = {
      irVersion: "v1alpha1",
      pinnedDigests: {},
      gates: [],
      factory: {
        apiVersion: "factory.oss/v1alpha1",
        kind: "Factory",
        metadata: { name: "parent-orchestrator", labels: {} },
        config: {
          sandboxes: { s1: { driver: "mock", image: "mock", egress: "deny-all", env: {} } },
          workflow: {
            steps: [
              {
                id: "spec-stage",
                kind: "factory",
                uses: "oci://ghcr.io/alice/spec-pack:v1",
                inputs: ["task"],
                outputs: ["spec"],
              },
              {
                id: "code-stage",
                kind: "work",
                sandbox: "s1",
                worker: "parent-code-worker",
                inputs: ["task", "spec-stage.spec"],
                outputs: ["changes"],
              },
            ],
          },
          triggers: [],
          publishers: [],
        },
      },
    };

    try {
      const summary = await engine.run(parentIr, makeTask(), { allowUnsafeLocal: true });
      assert.equal(summary.run.status, "SUCCEEDED");
      assert.equal(parentSawChildSpec, "# Child Spec Output\n");
      assert.ok(summary.artifacts["spec-stage.spec"]);
      // Verify child attestations rolled up into parent's cryptographic Ledger
      const atts = engine.store.getAttestations(summary.run.id);
      assert.ok(atts.some((a) => a.stepId === "spec-stage/draft"));
      assert.ok(atts.some((a) => a.stepId === "code-stage"));
    } finally {
      engine.store.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks circular sub-factory recursion fail-closed via maxDepth guard", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-subfactory-cycle-"));
    const recursiveIr: CanonicalIR = {
      irVersion: "v1alpha1",
      pinnedDigests: {},
      gates: [],
      factory: {
        apiVersion: "factory.oss/v1alpha1",
        kind: "Factory",
        metadata: { name: "loop-pack", labels: {} },
        config: {
          sandboxes: {},
          workflow: {
            steps: [{ id: "self", kind: "factory", uses: "oci://loop:v1", inputs: ["task"], outputs: [] }],
          },
          triggers: [],
          publishers: [],
        },
      },
    };

    const engine = new WorkflowEngine({
      stateDir: path.join(tmpDir, ".factory"),
      workspaceRoot: tmpDir,
      plugins: { sandboxes: new Map(), workers: new Map(), verifiers: new Map(), publishers: new Map() },
      subFactoryResolver: async () => ({ ir: recursiveIr, workspaceRoot: tmpDir }),
    });

    try {
      const summary = await engine.run(recursiveIr, makeTask());
      assert.equal(summary.run.status, "FAILED");
      assert.match(summary.run.errorMessage ?? "", /recursion depth limit/);
    } finally {
      engine.store.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
