import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  SPI_VERSION,
  type CanonicalIR,
  type HumanApprovalPrompt,
  type HumanChannel,
  type PublisherDriver,
  type SandboxDriver,
  type Task,
} from "@open-factory/spec";
import { WorkflowEngine } from "./engine.js";

describe("v0.6 HumanChannel SPI, channelOverride, and repoRef persistence across resume", () => {
  it("invokes HumanChannel.present() via channelOverride with artifact previews and retains repoRef on resume", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-v06-channel-"));
    const presented: HumanApprovalPrompt[] = [];
    let publishedLocalRepoPath: unknown;

    const mockSandbox: SandboxDriver = {
      handshake: { spiVersion: SPI_VERSION, name: "mock", capabilities: [] },
      async create(req) {
        return { id: `sbx_${req.stepId}`, driver: "mock", image: "mock", workDir: tmpDir };
      },
      async exec(req) {
        await writeFile(
          path.join(req.outputDir, "spec.md"),
          "# Feature Spec\n- Support SSO\n- Question: SAML or OIDC?\n",
          "utf8",
        );
        return { exitCode: 0, durationMs: 5, stdout: "ok", stderr: "" };
      },
      async destroy() {},
    };

    const customChannel: HumanChannel = {
      handshake: { spiVersion: SPI_VERSION, name: "custom-channel", capabilities: ["channel.bidirectional"] },
      async present(req) {
        presented.push(req);
        return { externalId: "ext_msg_99" };
      },
    };

    const mockPublisher: PublisherDriver = {
      handshake: { spiVersion: SPI_VERSION, name: "github-pr", capabilities: [] },
      async publish(req) {
        publishedLocalRepoPath = req.options?.localRepoPath;
        return { publishId: "pub_1", summary: "ok" };
      },
    };

    const engine = new WorkflowEngine({
      stateDir: path.join(tmpDir, ".factory"),
      workspaceRoot: tmpDir,
      plugins: {
        sandboxes: new Map([["mock", mockSandbox]]),
        workers: new Map(),
        verifiers: new Map(),
        publishers: new Map([["github-pr", mockPublisher]]),
        channels: new Map([["custom-channel", customChannel]]),
      },
    });

    const ir: CanonicalIR = {
      irVersion: "v1alpha1",
      pinnedDigests: {},
      gates: [],
      factory: {
        apiVersion: "factory.oss/v1alpha1",
        kind: "Factory",
        metadata: { name: "channel-test", labels: {} },
        config: {
          triggers: [{ type: "manual" }],
          sandboxes: {
            s1: { driver: "mock", image: "mock", egress: "deny-all", env: {} },
          },
          workflow: {
            steps: [
              { id: "spec", kind: "work", sandbox: "s1", worker: "mock", inputs: ["task"], outputs: ["spec"] },
              {
                id: "clarify",
                kind: "approve",
                worker: "slack-approval", // overridden at runtime via channelOverride!
                prompt: "Review spec.md and reply",
                inputs: ["task", "spec.spec"],
                onReject: { loopTo: "spec", maxIterations: 3 },
              },
            ],
          },
          publishers: [{ name: "github-pr", driver: "github-pr", requireGates: [], options: { dryRun: true } }],
        },
      },
    };

    const task: Task = {
      id: "t1",
      type: "ad-hoc",
      title: "Add SSO",
      description: "Add SSO login",
      payload: {},
      createdAt: new Date().toISOString(),
    };

    try {
      await writeFile(path.join(tmpDir, "README.md"), "# Demo Repo\n", "utf8");
      // Run with channelOverride swapping slack-approval -> custom-channel
      const paused = await engine.run(ir, task, {
        repoPath: tmpDir,
        channelOverride: "custom-channel",
        allowUnsafeLocal: true,
      });
      assert.equal(paused.run.status, "AWAITING_HUMAN");
      assert.ok(paused.run.resumeToken);
      assert.equal(presented.length, 1);
      assert.equal(presented[0]!.canRevise, true);
      assert.equal(presented[0]!.loopTo, "spec");
      assert.equal(presented[0]!.artifacts.length, 1);
      assert.equal(presented[0]!.artifacts[0]!.name, "spec.md");
      assert.ok(presented[0]!.artifacts[0]!.preview?.includes("Support SSO"));

      // Resume WITHOUT passing repoPath again — engine should restore _repoRef automatically!
      const finished = await engine.resume(paused.run.id, paused.run.resumeToken!, true, {
        responsePayload: "Use OIDC",
      });
      assert.equal(finished.run.status, "SUCCEEDED");
      assert.equal(publishedLocalRepoPath, tmpDir);
    } finally {
      engine.store.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
