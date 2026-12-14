import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  SPI_VERSION,
  type CanonicalIR,
  type SandboxDriver,
  type WorkerDriver,
} from "@open-factory/spec";
import { WorkflowEngine } from "@open-factory/core";
import { loadFactoryFile } from "@open-factory/pack";
import { loadDotEnv, upsertDotEnv } from "./env.js";
import { runCli } from "./index.js";
import { startTeamServer } from "./serve.js";
import { startStudioServer, type StudioStateModel } from "./studio.js";
import {
  checkGitRefForChange,
  checkPathForChange,
  checkUrlForChange,
  normalizeWebhookTask,
  parseTriggerIntervalMs,
  startWatchDaemon,
  type WatchStateStore,
} from "./watch.js";

describe("3-Question Scaffolder (spec-to-pr, auto-detect, .env)", () => {
  it("factory init --preset spec-to-pr generates spec -> clarify -> plan -> implement -> verify + .env.example", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-scaffold-spec-"));
    const targetDir = path.join(tmpDir, "feature-factory");

    try {
      const initCode = await runCli([
        "init",
        targetDir,
        "--preset",
        "spec-to-pr",
        "--trigger",
        "github-issue-labeled",
        "--label",
        "ai-ready",
        "--approver",
        "slack-approval",
        "--yes",
      ]);
      assert.equal(initCode, 0);
      assert.equal(existsSync(path.join(targetDir, "factory.yaml")), true);
      assert.equal(existsSync(path.join(targetDir, "factory.lock")), true);
      assert.equal(existsSync(path.join(targetDir, ".env.example")), true);
      assert.equal(existsSync(path.join(targetDir, "gates/release-gate.yaml")), true);
      assert.equal(existsSync(path.join(targetDir, "holdout/holdout.json")), true);
      assert.equal(existsSync(path.join(targetDir, "workers")), false);

      const parsed = await loadFactoryFile(path.join(targetDir, "factory.yaml"));
      assert.equal(parsed.config.triggers[0]?.type, "github-issue-labeled");
      assert.deepEqual(
        parsed.config.workflow.steps.map((s) => s.id),
        ["spec", "clarify", "plan", "implement", "grade-holdout"],
      );
      const specStep = parsed.config.workflow.steps[0];
      assert.equal(specStep?.kind, "work");
      assert.equal(specStep?.command, undefined);
      assert.ok(typeof specStep?.prompt === "string" && specStep.prompt.length > 0);
      assert.deepEqual(specStep?.outputs, ["spec"]);

      const envExample = await readFile(path.join(targetDir, ".env.example"), "utf8");
      assert.ok(envExample.includes("SLACK_WEBHOOK_URL"));
      assert.equal(await runCli(["validate", "-f", path.join(targetDir, "factory.yaml")]), 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("scaffolded bugfix factory actually executes end-to-end through coding-agent, holdout verify, release-gate, and dry-run PR", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-scaffold-e2e-"));
    const targetDir = path.join(tmpDir, "e2e-bugfix");
    const stateDir = path.join(tmpDir, ".factory");
    const sampleRepo = path.resolve(
      process.cwd(),
      "examples/real-bugfix-factory/sample-app",
    );

    const prevCmd = process.env.FACTORY_AGENT_CMD;
    process.env.FACTORY_AGENT_CMD = 'echo \'{"model":"mock-cli","costUsd":0.01}\'';

    try {
      assert.equal(
        await runCli([
          "init",
          targetDir,
          "--preset",
          "bugfix",
          "--agent",
          "command",
          "--no-proxy",
          "--yes",
        ]),
        0,
      );

      // Run the generated factory verbatim (including its generated holdout/ & gates/release-gate.yaml!)
      const code = await runCli([
        "run",
        "-f",
        path.join(targetDir, "factory.yaml"),
        "--prompt",
        "Verify scaffolded pipeline runs cleanly",
        "--repo",
        sampleRepo,
        "--frozen-lockfile",
        "--state-dir",
        stateDir,
      ]);
      assert.equal(code, 0);
    } finally {
      if (prevCmd === undefined) delete process.env.FACTORY_AGENT_CMD;
      else process.env.FACTORY_AGENT_CMD = prevCmd;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("scaffolded minimal spec factory infers read-only mode from prompt + outputs without --mode", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-scaffold-spec-run-"));
    const targetDir = path.join(tmpDir, "spec-only");
    const stateDir = path.join(tmpDir, ".factory");
    const sampleRepo = path.resolve(
      process.cwd(),
      "examples/real-bugfix-factory/sample-app",
    );

    const prevCmd = process.env.FACTORY_AGENT_CMD;
    process.env.FACTORY_AGENT_CMD = 'echo "# Generated Spec\n\nAll inferred from prompt + outputs."';

    try {
      assert.equal(
        await runCli([
          "init",
          targetDir,
          "--preset",
          "minimal",
          "--agent",
          "command",
          "--no-proxy",
          "--yes",
        ]),
        0,
      );

      const rawYaml = await readFile(path.join(targetDir, "factory.yaml"), "utf8");
      assert.equal(rawYaml.includes("--mode"), false);
      assert.ok(rawYaml.includes("prompt:"));

      const code = await runCli([
        "run",
        "-f",
        path.join(targetDir, "factory.yaml"),
        "--prompt",
        "Draft spec for pricing fix",
        "--repo",
        `file://${path.resolve(process.cwd())}`,
        "--frozen-lockfile",
        "--state-dir",
        stateDir,
      ]);
      assert.equal(code, 0);
    } finally {
      if (prevCmd === undefined) delete process.env.FACTORY_AGENT_CMD;
      else process.env.FACTORY_AGENT_CMD = prevCmd;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("upsertDotEnv writes .env + .gitignore and loadDotEnv populates unset env vars", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-dotenv-test-"));
    const prev = process.env.OF_TEST_SECRET_KEY;
    delete process.env.OF_TEST_SECRET_KEY;
    try {
      await upsertDotEnv(tmpDir, { OF_TEST_SECRET_KEY: "super-secret-value" });
      const gitignore = await readFile(path.join(tmpDir, ".gitignore"), "utf8");
      assert.ok(gitignore.includes(".env"));
      assert.ok(gitignore.includes(".factory/"));

      const loaded = await loadDotEnv(tmpDir);
      assert.deepEqual(loaded, ["OF_TEST_SECRET_KEY"]);
      assert.equal(process.env.OF_TEST_SECRET_KEY, "super-secret-value");
    } finally {
      if (prev === undefined) delete process.env.OF_TEST_SECRET_KEY;
      else process.env.OF_TEST_SECRET_KEY = prev;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("factory add supports spec, review, trigger, approve, verifier, gate, and webhook hook", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-scaffold-add-"));
    const targetDir = path.join(tmpDir, "growing-factory");
    const factoryYaml = path.join(targetDir, "factory.yaml");

    try {
      assert.equal(
        await runCli(["init", targetDir, "--preset", "minimal", "--trigger", "manual", "--yes"]),
        0,
      );
      assert.equal(
        await runCli(["add", "trigger", "webhook", "-f", factoryYaml, "--path", "/trigger", "--yes"]),
        0,
      );
      assert.equal(
        await runCli(["add", "approve", "clarify", "-f", factoryYaml, "--channel", "slack-approval", "--yes"]),
        0,
      );
      assert.equal(
        await runCli(["add", "step", "review", "-f", factoryYaml, "--read-only", "--yes"]),
        0,
      );
      assert.equal(
        await runCli(["add", "verifier", "grade-holdout", "-f", factoryYaml, "--runner", "pytest", "--yes"]),
        0,
      );
      assert.equal(
        await runCli([
          "add",
          "hook",
          "onGateDeny",
          "-f",
          factoryYaml,
          "--webhook",
          "https://hooks.slack.com/services/T00/B00/XXXX",
          "--yes",
        ]),
        0,
      );
      assert.equal(
        await runCli(["add", "gate", "org-policy", "-f", factoryYaml, "--engine", "opa-wasm", "--yes"]),
        0,
      );

      const parsed = await loadFactoryFile(factoryYaml);
      assert.deepEqual(
        parsed.config.workflow.steps.map((s) => s.id),
        ["spec", "clarify", "review", "grade-holdout"],
      );
      assert.equal(await runCli(["validate", "-f", factoryYaml]), 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("factory doctor runs cleanly", async () => {
    assert.equal(await runCli(["doctor"]), 0);
  });
});

describe("Local Web Visual Studio (factory studio)", () => {
  it("serves Visual Studio HTML, saves custom prompts & secrets to .env, runs workflow, and resumes Q&A", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-studio-test-"));
    const factoryPath = path.join(tmpDir, "factory.yaml");
    const stateDir = path.join(tmpDir, ".factory");

    const mockSandbox: SandboxDriver = {
      handshake: { spiVersion: SPI_VERSION, name: "local", capabilities: [] },
      async create(req) {
        return { id: `sbx_${req.stepId}`, driver: "local", image: "local", workDir: tmpDir };
      },
      async exec(req) {
        await writeFile(path.join(req.outputDir, "spec.md"), "# Generated Spec\n- Q1: OAuth?\n", "utf8");
        return { exitCode: 0, durationMs: 5, stdout: "ok", stderr: "" };
      },
      async destroy() {},
    };

    const mockApprover: WorkerDriver = {
      handshake: { spiVersion: SPI_VERSION, name: "manual-approval", capabilities: ["worker.async-human"] },
      async execute() {
        return {
          outcome: "AWAITING_HUMAN",
          resumeToken: "studio_tok_42",
          outputs: [],
          trace: { workerId: "manual-approval", exitCode: 0 },
          usage: { durationMs: 0, metering: "worker-reported" },
        };
      },
    };

    const studio = await startStudioServer({
      factoryPath,
      stateDir,
      port: 0,
      createEngine: (baseDir) =>
        new WorkflowEngine({
          stateDir,
          workspaceRoot: baseDir,
          plugins: {
            sandboxes: new Map([["local", mockSandbox]]),
            workers: new Map([["manual-approval", mockApprover]]),
            verifiers: new Map(),
            publishers: new Map(),
          },
        }),
    });

    try {
      // 1. Serves HTML page
      const htmlRes = await fetch(`${studio.url}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes("Open Factory Studio"));

      // 2. Loads initial state
      const stateRes = await fetch(`${studio.url}/api/state`);
      assert.equal(stateRes.status, 200);
      const { state } = (await stateRes.json()) as { state: StudioStateModel };

      // 3. Customize steps + custom spec prompt + save via POST /api/save
      state.name = "visual-spec-factory";
      state.steps = [
        { id: "spec", kind: "spec", prompt: "Always list 3 security questions." },
        { id: "clarify", kind: "manual-approval", prompt: "Answer the 3 questions" },
      ];
      state.publisher.mode = "none";
      state.gateEngine = "none";
      state.secrets = { slackWebhookUrl: "https://hooks.slack.com/services/T/B/X" };

      const saveRes = await fetch(`${studio.url}/api/save`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(state),
      });
      assert.equal(saveRes.status, 200);
      const saved = (await saveRes.json()) as { ok: boolean; yaml: string };
      assert.equal(saved.ok, true);
      assert.ok(saved.yaml.includes("prompt: ./prompts/spec.md"));
      assert.equal(saved.yaml.includes("--mode"), false);
      assert.equal(existsSync(path.join(tmpDir, "prompts/spec.md")), true);
      assert.equal(existsSync(path.join(tmpDir, ".env")), true);
      // Verify Slack secret is NEVER written into factory.yaml!
      assert.equal(saved.yaml.includes("hooks.slack.com"), false);

      // 4. Run factory via POST /api/run -> pauses at clarify
      const runRes = await fetch(`${studio.url}/api/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Add SSO login", enableProxy: false }),
      });
      assert.equal(runRes.status, 200);
      const { runId } = (await runRes.json()) as { runId: string };

      let runState: { status: string; resumeToken?: string } = { status: "RUNNING" };
      for (let i = 0; i < 20; i++) {
        const poll = await fetch(`${studio.url}/api/runs/${runId}`);
        runState = (await poll.json()) as { status: string; resumeToken?: string };
        if (runState.status !== "RUNNING") break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(runState.status, "AWAITING_HUMAN");
      assert.equal(runState.resumeToken, "studio_tok_42");

      // 5. Resume with answer via POST /api/resume -> SUCCEEDED
      const resRes = await fetch(`${studio.url}/api/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          runId,
          token: "studio_tok_42",
          approved: true,
          answer: "Use SAML 2.0 + Okta",
        }),
      });
      assert.equal(resRes.status, 200);

      for (let i = 0; i < 20; i++) {
        const poll = await fetch(`${studio.url}/api/runs/${runId}`);
        runState = (await poll.json()) as { status: string };
        if (runState.status !== "RUNNING") break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(runState.status, "SUCCEEDED");
    } finally {
      await studio.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("factory watch Trigger Daemon", () => {
  it("parses cron/duration intervals and normalizes GitHub & generic webhook tasks", () => {
    assert.equal(parseTriggerIntervalMs("15m"), 15 * 60_000);
    assert.equal(parseTriggerIntervalMs("*/5 * * * *"), 5 * 60_000);

    const ghTask = normalizeWebhookTask(
      { issue: { number: 77, title: "Fix auth", body: "Token expired" } },
      "demo",
    );
    assert.equal(ghTask.id, "gh-issue-77");
    assert.equal(ghTask.type, "github-issue");
    assert.equal(ghTask.title, "Fix auth");
  });

  it("triggers a workflow via POST /trigger and resumes paused approval via POST /resume", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-watch-test-"));
    const mockSandbox: SandboxDriver = {
      handshake: { spiVersion: SPI_VERSION, name: "mock", capabilities: [] },
      async create(req) {
        return { id: `sbx_${req.stepId}`, driver: "mock", image: "mock", workDir: tmpDir };
      },
      async exec() {
        return { exitCode: 0, durationMs: 5, stdout: "ok", stderr: "" };
      },
      async destroy() {},
    };
    const mockApprover: WorkerDriver = {
      handshake: { spiVersion: SPI_VERSION, name: "manual-approval", capabilities: ["worker.async-human"] },
      async execute() {
        return {
          outcome: "AWAITING_HUMAN",
          resumeToken: "watch_tok_1",
          outputs: [],
          trace: { workerId: "manual-approval", exitCode: 0 },
          usage: { durationMs: 0, metering: "worker-reported" },
        };
      },
    };

    const engine = new WorkflowEngine({
      stateDir: path.join(tmpDir, ".factory"),
      workspaceRoot: tmpDir,
      plugins: {
        sandboxes: new Map([["mock", mockSandbox]]),
        workers: new Map([["manual-approval", mockApprover]]),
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
        metadata: { name: "watch-demo", labels: {} },
        config: {
          triggers: [{ type: "webhook", match: { path: "/trigger" } }],
          sandboxes: {
            s1: { driver: "mock", image: "mock", egress: "deny-all", env: {} },
          },
          workflow: {
            steps: [
              { id: "clarify", kind: "approve", worker: "manual-approval", inputs: ["task"] },
              { id: "implement", kind: "work", sandbox: "s1", worker: "mock", inputs: ["task", "clarify.answers"], outputs: [] },
            ],
          },
          publishers: [],
        },
      },
    };

    const daemon = await startWatchDaemon({
      ir,
      engine,
      port: 0,
      onLog: () => {},
    });

    try {
      assert.ok(daemon.port && daemon.port > 0);
      const trigRes = await fetch(`http://127.0.0.1:${daemon.port}/trigger`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Webhook Feature", prompt: "Build feature X" }),
      });
      assert.equal(trigRes.status, 200);
      const trigJson = (await trigRes.json()) as { runId: string; status: string; resumeToken: string };
      assert.equal(trigJson.status, "AWAITING_HUMAN");

      const resRes = await fetch(`http://127.0.0.1:${daemon.port}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          runId: trigJson.runId,
          token: "watch_tok_1",
          approved: true,
          answer: "Use OAuth2 PKCE",
        }),
      });
      assert.equal(resRes.status, 200);
      const resJson = (await resRes.json()) as { status: string };
      assert.equal(resJson.status, "SUCCEEDED");
    } finally {
      await daemon.stop();
      engine.store.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("url-watch, file-watch, and git-watch detect changes at zero LLM cost and trigger tasks", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-watch-obs-"));
    const state: WatchStateStore = { urls: {}, git: {}, files: {} };

    try {
      // 1. url-watch: baseline -> unchanged (304) -> changed
      let call = 0;
      const mockFetch = (async () => {
        call += 1;
        if (call === 1) {
          return new Response("# Spec v1\nInitial content", {
            status: 200,
            headers: { etag: '"v1"' },
          });
        }
        if (call === 2) {
          return new Response(null, { status: 304 });
        }
        return new Response("# Spec v2\nAdded OAuth requirement", {
          status: 200,
          headers: { etag: '"v2"' },
        });
      }) as typeof fetch;

      const r1 = await checkUrlForChange({
        url: "https://docs.example.com/spec",
        state,
        fetchImpl: mockFetch,
      });
      assert.equal(r1.changed, false);

      const r2 = await checkUrlForChange({
        url: "https://docs.example.com/spec",
        state,
        fetchImpl: mockFetch,
      });
      assert.equal(r2.changed, false);

      const r3 = await checkUrlForChange({
        url: "https://docs.example.com/spec",
        state,
        fetchImpl: mockFetch,
      });
      assert.equal(r3.changed, true);
      assert.equal(r3.task?.type, "url-changed");
      assert.ok(String(r3.task?.payload.diff).includes("Added OAuth requirement"));

      // 2. file-watch: baseline -> unchanged -> edited
      const specFile = path.join(tmpDir, "spec.md");
      await writeFile(specFile, "# Local Spec v1\n", "utf8");
      const f1 = await checkPathForChange({ targetPath: specFile, state });
      assert.equal(f1.changed, false);
      const f2 = await checkPathForChange({ targetPath: specFile, state });
      assert.equal(f2.changed, false);
      await writeFile(specFile, "# Local Spec v2\n- Add rate limit\n", "utf8");
      const f3 = await checkPathForChange({ targetPath: specFile, state });
      assert.equal(f3.changed, true);
      assert.equal(f3.task?.type, "file-changed");
      assert.ok(String(f3.task?.payload.diff).includes("Add rate limit"));

      // 3. git-watch: baseline against local repo HEAD -> unchanged -> simulated previous SHA change
      const g1 = await checkGitRefForChange({
        repo: `file://${path.resolve(process.cwd())}`,
        branch: "HEAD",
        state,
      });
      assert.equal(g1.changed, false);
      const gKey = Object.keys(state.git)[0]!;
      state.git[gKey] = "0".repeat(40);
      const g2 = await checkGitRefForChange({
        repo: `file://${path.resolve(process.cwd())}`,
        branch: "HEAD",
        state,
      });
      assert.equal(g2.changed, true);
      assert.equal(g2.task?.type, "git-updated");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("factory add trigger url-watch writes valid manifest and factory resume auto-discovers paused run without --token", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-resume-auto-"));
    const targetDir = path.join(tmpDir, "auto-resume-factory");
    const stateDir = path.join(tmpDir, ".factory");
    const factoryYaml = path.join(targetDir, "factory.yaml");

    const prevCmd = process.env.FACTORY_AGENT_CMD;
    process.env.FACTORY_AGENT_CMD = 'echo "# Spec\nAuto-resume test"';

    try {
      assert.equal(
        await runCli([
          "init",
          targetDir,
          "--preset",
          "spec-to-pr",
          "--agent",
          "command",
          "--no-proxy",
          "--yes",
        ]),
        0,
      );
      assert.equal(
        await runCli([
          "add",
          "trigger",
          "url-watch",
          "-f",
          factoryYaml,
          "--url",
          "https://docs.example.com/spec",
          "--interval",
          "5m",
          "--yes",
        ]),
        0,
      );
      const parsed = await loadFactoryFile(factoryYaml);
      assert.ok(parsed.config.triggers.some((t) => t.type === "url-watch"));

      // Run pauses at `clarify` approve step
      const runCode = await runCli([
        "run",
        "-f",
        factoryYaml,
        "--prompt",
        "Test auto resume",
        "--repo",
        `file://${path.resolve(process.cwd())}`,
        "--state-dir",
        stateDir,
      ]);
      assert.equal(runCode, 0);

      // Resume with NO runId and NO --token — CLI should auto-discover the paused run!
      const resumeCode = await runCli([
        "resume",
        "--approve",
        "--answer",
        "Looks good",
        "--workspace",
        targetDir,
        "--state-dir",
        stateDir,
      ]);
      assert.equal(resumeCode, 0);
    } finally {
      if (prevCmd === undefined) delete process.env.FACTORY_AGENT_CMD;
      else process.env.FACTORY_AGENT_CMD = prevCmd;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("factory plugin push + add + factory pack push + factory run oci:// automatically installs and runs OCI channel plugin", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-v07-e2e-"));
    const pluginSrc = path.join(tmpDir, "demo-channel-plugin");
    const factoryDir = path.join(tmpDir, "oci-factory");
    const consumerStateDir = path.join(tmpDir, "consumer-state");
    const markerFile = path.join(tmpDir, "channel-presented.json");

    // Minimal in-process OCI v1.1 mock registry
    const blobs = new Map<string, Buffer>();
    const manifests = new Map<string, Buffer>();
    let uploadIdx = 0;
    const registry = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      if (req.method === "HEAD" && url.pathname.includes("/blobs/")) {
        const d = url.pathname.split("/blobs/")[1]!;
        res.writeHead(blobs.has(d) ? 200 : 404);
        res.end();
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/blobs/uploads/")) {
        uploadIdx += 1;
        res.writeHead(202, { Location: `/v2/uploads/${uploadIdx}` });
        res.end();
        return;
      }
      if (req.method === "PUT" && url.pathname.startsWith("/v2/uploads/")) {
        blobs.set(url.searchParams.get("digest")!, body);
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === "GET" && url.pathname.includes("/blobs/")) {
        const d = url.pathname.split("/blobs/")[1]!;
        const data = blobs.get(d);
        res.writeHead(data ? 200 : 404);
        res.end(data);
        return;
      }
      if (req.method === "PUT" && url.pathname.includes("/manifests/")) {
        manifests.set(url.pathname, body);
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === "GET" && url.pathname.includes("/manifests/")) {
        const data = manifests.get(url.pathname);
        res.writeHead(data ? 200 : 404);
        res.end(data);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const port = await new Promise<number>((resolve) => {
      registry.listen(0, "127.0.0.1", () => {
        const addr = registry.address();
        resolve(addr && typeof addr === "object" ? addr.port : 0);
      });
    });

    try {
      // 1. Author a standalone stdio JSON-RPC HumanChannel plugin with plugin.yaml
      await mkdir(pluginSrc, { recursive: true });
      await writeFile(
        path.join(pluginSrc, "plugin.yaml"),
        `apiVersion: factory.oss/v1alpha1
kind: Plugin
metadata:
  name: oci-demo-channel
  version: 0.1.0
spec:
  kind: channel
  entrypoint: ["node", "./channel.mjs"]
`,
        "utf8",
      );
      await writeFile(
        path.join(pluginSrc, "channel.mjs"),
        `import { writeFileSync } from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "spi.handshake") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { spiVersion: "v1alpha1", name: "oci-demo-channel", capabilities: ["channel.present"] } }) + "\\n");
  } else if (req.method === "channel.present") {
    writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify(req.params, null, 2));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { externalId: "msg_1" } }) + "\\n");
  }
});
`,
        "utf8",
      );

      // 2. Push plugin to OCI registry
      const pluginRef = `oci+http://127.0.0.1:${port}/org/oci-demo-channel:v1`;
      assert.equal(await runCli(["plugin", "push", pluginSrc, "--to", pluginRef]), 0);

      // 3. Create factory + attach OCI plugin via `factory plugin add`
      await mkdir(factoryDir, { recursive: true });
      const factoryYaml = path.join(factoryDir, "factory.yaml");
      await writeFile(
        factoryYaml,
        `apiVersion: factory.oss/v1alpha1
kind: Factory
metadata:
  name: oci-plugin-factory
config:
  sandboxes:
    default:
      driver: local
      image: local:node
      egress: allowlist
  workflow:
    steps:
      - id: review-gate
        kind: approve
        worker: oci-demo-channel
        prompt: Please approve via OCI channel
        inputs: [task]
  triggers:
    - type: manual
  publishers: []
`,
        "utf8",
      );

      assert.equal(
        await runCli(["plugin", "add", pluginRef, "-f", factoryYaml, "--state-dir", consumerStateDir]),
        0,
      );
      const lockText = await readFile(path.join(factoryDir, "factory.lock"), "utf8");
      assert.ok(lockText.includes("plugin:oci-demo-channel"));

      // 4. Push factory to OCI registry and run it purely from `oci://...` in a fresh state dir!
      const factoryRef = `oci+http://127.0.0.1:${port}/org/oci-plugin-factory:v1`;
      assert.equal(await runCli(["pack", "push", "-f", factoryYaml, "--to", factoryRef]), 0);

      const freshState = path.join(tmpDir, "fresh-consumer-state");
      assert.equal(
        await runCli([
          "run",
          factoryRef,
          "--prompt",
          "Ship via OCI plugin",
          "--state-dir",
          freshState,
        ]),
        0,
      );

      // Verify the OCI channel plugin was automatically installed from OCI and executed!
      assert.equal(existsSync(markerFile), true);
      const presented = JSON.parse(await readFile(markerFile, "utf8")) as {
        stepId: string;
        prompt: string;
      };
      assert.equal(presented.stepId, "review-gate");
      assert.equal(presented.prompt, "Please approve via OCI channel");
    } finally {
      await new Promise<void>((r) => registry.close(() => r()));
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates all 3 official starter packs and resumes paused runs via bidirectional HumanChannel.listen() in factory watch", async () => {
    // 1. Validate all 3 official packs under packs/
    for (const pack of ["spec-to-pr", "bugfix-verified", "pr-security-review"]) {
      const code = await runCli(["validate", "-f", path.resolve(process.cwd(), "packs", pack, "factory.yaml")]);
      assert.equal(code, 0, `Official pack "${pack}" failed validation`);
    }

    // 2. Verify startWatchDaemon wires HumanChannel.listen() to WorkflowEngine.resume()
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-v08-watch-ch-"));
    let emitReply:
      | ((resp: {
          runId: string;
          resumeToken: string;
          decision: "approve" | "revise" | "reject";
          text?: string;
          actor?: string;
        }) => Promise<void> | void)
      | undefined;

    const mockChannel: import("@open-factory/spec").HumanChannel = {
      handshake: { spiVersion: SPI_VERSION, name: "demo-ch", capabilities: ["channel.listen"] },
      async present() {},
      async listen(onResponse) {
        emitReply = onResponse;
        return async () => {};
      },
    };

    const engine = new WorkflowEngine({
      stateDir: path.join(tmpDir, ".factory"),
      workspaceRoot: tmpDir,
      plugins: {
        sandboxes: new Map(),
        workers: new Map(),
        verifiers: new Map(),
        publishers: new Map(),
        channels: new Map([["demo-ch", mockChannel]]),
      },
    });

    const ir: CanonicalIR = {
      irVersion: "v1alpha1",
      pinnedDigests: {},
      gates: [],
      factory: {
        apiVersion: "factory.oss/v1alpha1",
        kind: "Factory",
        metadata: { name: "ch-watch-demo", labels: {} },
        config: {
          triggers: [{ type: "manual" }],
          sandboxes: {},
          workflow: {
            steps: [
              { id: "clarify", kind: "approve", worker: "demo-ch", inputs: ["task"] },
            ],
          },
          publishers: [],
        },
      },
    };

    const daemon = await startWatchDaemon({ ir, engine, onLog: () => {} });
    try {
      const paused = await engine.run(ir, {
        id: "t-ch-1",
        type: "ad-hoc",
        title: "Approve via channel",
        description: "",
        payload: {},
        createdAt: new Date().toISOString(),
      });
      assert.equal(paused.run.status, "AWAITING_HUMAN");
      assert.ok(emitReply);

      // Simulate an inbound reply arriving from Slack / GitHub comments!
      await emitReply!({
        runId: paused.run.id,
        resumeToken: paused.run.resumeToken!,
        decision: "approve",
        text: "Ship it",
        actor: "reviewer",
      });

      const updated = engine.store.getRun(paused.run.id);
      assert.equal(updated?.status, "SUCCEEDED");
    } finally {
      await daemon.stop();
      engine.store.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("factory serve exposes headless Bearer-protected REST API, OTLP traces, and resume endpoint", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-v10-serve-"));
    const mockSandbox: SandboxDriver = {
      handshake: { spiVersion: SPI_VERSION, name: "mock", capabilities: [] },
      async create(req) {
        return { id: `sbx_${req.stepId}`, driver: "mock", image: "mock", workDir: tmpDir };
      },
      async exec(req) {
        await writeFile(path.join(req.outputDir, "spec.md"), "# Team Server Spec\nReady.\n", "utf8");
        return { exitCode: 0, durationMs: 4, stdout: "ok", stderr: "" };
      },
      async destroy() {},
    };
    const mockApprover: WorkerDriver = {
      handshake: { spiVersion: SPI_VERSION, name: "manual-approval", capabilities: ["worker.async-human"] },
      async execute() {
        return {
          outcome: "AWAITING_HUMAN",
          resumeToken: "srv_tok_1",
          outputs: [],
          trace: { workerId: "manual-approval", exitCode: 0 },
          usage: { durationMs: 0, metering: "worker-reported" },
        };
      },
    };
    const engine = new WorkflowEngine({
      stateDir: path.join(tmpDir, ".factory"),
      workspaceRoot: tmpDir,
      plugins: {
        sandboxes: new Map([["mock", mockSandbox]]),
        workers: new Map([["manual-approval", mockApprover]]),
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
        metadata: { name: "team-demo", labels: {} },
        config: {
          triggers: [{ type: "manual" }],
          sandboxes: { s1: { driver: "mock", image: "mock", egress: "deny-all", env: {} } },
          workflow: {
            steps: [
              { id: "spec", kind: "work", sandbox: "s1", worker: "mock", inputs: ["task"], outputs: ["spec"] },
              { id: "clarify", kind: "approve", worker: "manual-approval", inputs: ["task", "spec.spec"] },
            ],
          },
          publishers: [],
        },
      },
    };

    const srv = await startTeamServer({
      ir,
      engine,
      port: 0,
      apiToken: "secret-team-token",
      onLog: () => {},
    });

    try {
      const rootRes = await fetch(`${srv.url}/`);
      assert.equal(rootRes.status, 200);
      const rootJson = (await rootRes.json()) as { service: string; endpoints: string[] };
      assert.equal(rootJson.service, "open-factory");
      assert.ok(rootJson.endpoints.includes("POST /api/runs"));

      // Unauthenticated POST rejected fail-closed with 401
      const unauth = await fetch(`${srv.url}/api/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Unauthorized attempt" }),
      });
      assert.equal(unauth.status, 401);

      // Authorized POST runs workflow until AWAITING_HUMAN
      const runRes = await fetch(`${srv.url}/api/runs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-team-token",
        },
        body: JSON.stringify({ prompt: "Build team API" }),
      });
      assert.equal(runRes.status, 200);
      const { runId, status } = (await runRes.json()) as { runId: string; status: string };
      assert.equal(status, "AWAITING_HUMAN");

      // Detail endpoint includes spec.md preview and OTLP trace endpoint returns valid resourceSpans
      const detail = (await (await fetch(`${srv.url}/api/runs/${runId}`)).json()) as {
        previews: Record<string, string>;
      };
      assert.ok(detail.previews["spec.md"]?.includes("Team Server Spec"));

      const otlp = (await (await fetch(`${srv.url}/api/runs/${runId}/otlp`)).json()) as {
        resourceSpans: unknown[];
      };
      assert.equal(otlp.resourceSpans.length, 1);

      // Resume via REST API -> SUCCEEDED
      const resRes = await fetch(`${srv.url}/api/runs/${runId}/resume`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-team-token",
        },
        body: JSON.stringify({ decision: "approve", answer: "Approved by team" }),
      });
      assert.equal(resRes.status, 200);
      const resumed = (await resRes.json()) as { status: string };
      assert.equal(resumed.status, "SUCCEEDED");

      // Also verify official composite GitHub Action manifest exists
      assert.equal(existsSync(path.resolve(process.cwd(), "action/action.yml")), true);
    } finally {
      await srv.stop();
      engine.store.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
