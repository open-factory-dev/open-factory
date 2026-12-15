import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  SPI_VERSION,
  type CanonicalIR,
  type GateManifest,
  type SandboxDriver,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxHandle,
  type Task,
  type WorkerDriver,
} from "@open-factory/spec";
import { S3ArtifactRouter, signAwsV4Headers } from "./cas.js";
import { WorkflowEngine } from "./engine.js";
import { BuiltinGateEvaluator, GateBroker } from "./gate.js";
import { HookRunner } from "./hooks.js";
import { LedgerSigner } from "./ledger.js";
import { loadExternalPlugins } from "./plugin-host.js";
import { extractTokenUsageFromBody, LlmCredentialProxy } from "./proxy.js";
import { verifyDsseEnvelope } from "./sigstore.js";

function makeTask(id = "task-v05"): Task {
  return {
    id,
    type: "feature",
    title: "v0.5 Hardening Verification",
    description: "End-to-end test task",
    payload: {},
    createdAt: new Date().toISOString(),
  };
}

function makeInlineSandbox(params?: {
  withSnapshot?: boolean;
  onExec?: (req: SandboxExecRequest) => Promise<void>;
}): SandboxDriver {
  const capabilities = ["sandbox.egress-deny-all"];
  if (params?.withSnapshot) capabilities.push("sandbox.snapshot");

  return {
    handshake: {
      spiVersion: SPI_VERSION,
      name: "inline-mock",
      capabilities,
    },
    async create(req) {
      return {
        id: `sbx_${req.stepId}_${req.iteration}`,
        driver: "inline-mock",
        image: req.config.image,
        workDir: os.tmpdir(),
      };
    },
    async exec(req): Promise<SandboxExecResult> {
      await params?.onExec?.(req);
      await writeFile(path.join(req.outputDir, "patch.diff"), "diff --git a/a b/a\n+ok\n", "utf8");
      return { exitCode: 0, durationMs: 12, stdout: "ok", stderr: "" };
    },
    ...(params?.withSnapshot
      ? {
          async snapshot(handle: SandboxHandle) {
            return {
              name: `${handle.id}.snap`,
              digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              sizeBytes: 42,
              mediaType: "application/vnd.open-factory.snapshot",
              casUri: "cas://sha256/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            };
          },
        }
      : {}),
    async destroy() {
      // no-op
    },
  };
}

describe("v0.5 Control Plane LLM & Credential Proxy", () => {
  it("extracts token usage from Anthropic JSON, OpenAI SSE, and Gemini responses", () => {
    const anthropic = extractTokenUsageFromBody(
      JSON.stringify({
        model: "claude-sonnet-4-20250514",
        usage: { input_tokens: 1200, output_tokens: 300 },
      }),
    );
    assert.equal(anthropic.model, "claude-sonnet-4-20250514");
    assert.equal(anthropic.inputTokens, 1200);
    assert.equal(anthropic.outputTokens, 300);

    const sse = extractTokenUsageFromBody(
      [
        'data: {"model":"gpt-4o","choices":[{"delta":{"content":"hi"}}]}',
        'data: {"model":"gpt-4o","usage":{"prompt_tokens":500,"completion_tokens":200}}',
        "data: [DONE]",
      ].join("\n"),
    );
    assert.equal(sse.model, "gpt-4o");
    assert.equal(sse.inputTokens, 500);
    assert.equal(sse.outputTokens, 200);

    const gemini = extractTokenUsageFromBody(
      JSON.stringify({
        model: "gemini-2.5-pro",
        usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 100 },
      }),
    );
    assert.equal(gemini.inputTokens, 800);
    assert.equal(gemini.outputTokens, 100);
  });

  it("rejects invalid tokens, injects real keys out-of-band, meters USD, and trips hard maxCostUsd circuit breaker", async () => {
    let seenUpstreamAuth = "";
    let exceededFired = false;

    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenUpstreamAuth = headers.get("x-api-key") ?? "";
      return new Response(
        JSON.stringify({
          model: "claude-opus-4",
          usage: { input_tokens: 100_000, output_tokens: 10_000 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const proxy = new LlmCredentialProxy({
      maxCostUsd: 1.0,
      credentials: { anthropicApiKey: "sk-ant-REAL-SECRET-NEVER-IN-SANDBOX" },
      fetchImpl: mockFetch,
      onBudgetExceeded: () => {
        exceededFired = true;
      },
    });

    // 1. Invalid token rejected with 401
    const unauth = await proxy.forwardRequest({
      provider: "anthropic",
      upstreamPath: "/v1/messages",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: Buffer.from("{}"),
      presentedToken: "wrong-token",
    });
    assert.equal(unauth.status, 401);

    // 2. Valid session token injects real key upstream and meters cost
    //    claude-opus-4: 100k input ($1.50) + 10k output ($0.75) = $2.25 > $1.00 cap
    const ok = await proxy.forwardRequest({
      provider: "anthropic",
      upstreamPath: "/v1/messages",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: Buffer.from('{"model":"claude-opus-4"}'),
      presentedToken: proxy.sessionToken,
    });
    assert.equal(ok.status, 200);
    assert.equal(seenUpstreamAuth, "sk-ant-REAL-SECRET-NEVER-IN-SANDBOX");
    assert.equal(exceededFired, true);

    const stats = proxy.getStats();
    assert.equal(stats.requestCount, 1);
    assert.equal(stats.inputTokens, 100_000);
    assert.equal(stats.outputTokens, 10_000);
    assert.ok(stats.totalCostUsd > 2.0);
    assert.equal(stats.budgetExceeded, true);

    // 3. Subsequent request is hard-blocked with HTTP 429 before touching upstream
    const blocked = await proxy.forwardRequest({
      provider: "anthropic",
      upstreamPath: "/v1/messages",
      method: "POST",
      headers: {},
      presentedToken: proxy.sessionToken,
    });
    assert.equal(blocked.status, 429);
  });
});

describe("v0.5 S3-Compatible Remote CAS (SigV4 + Integrity)", () => {
  it("signs AWS SigV4 headers, round-trips objects, and fails closed on corrupted blobs", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-s3-test-"));
    const objects = new Map<string, Buffer>();
    const authHeaders: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      authHeaders.push(headers.get("authorization") ?? "");

      if (method === "PUT") {
        const body = init?.body;
        const buf = Buffer.isBuffer(body)
          ? body
          : body instanceof Uint8Array
            ? Buffer.from(body)
            : Buffer.from(String(body ?? ""));
        objects.set(url, buf);
        return new Response("", { status: 200 });
      }
      if (method === "GET") {
        const found = objects.get(url);
        if (!found) return new Response("NoSuchKey", { status: 404 });
        return new Response(new Uint8Array(found), { status: 200 });
      }
      return new Response("Unsupported", { status: 405 });
    };

    try {
      const sigHeaders = signAwsV4Headers({
        method: "PUT",
        url: new URL("https://s3.us-east-1.amazonaws.com/my-bucket/cas/test"),
        region: "us-east-1",
        service: "s3",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        payloadHash: createHash("sha256").update("hello").digest("hex"),
        now: new Date("2026-12-08T00:00:00Z"),
      });
      assert.ok((sigHeaders.authorization ?? "").startsWith("AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261208/us-east-1/s3/aws4_request"));
      assert.equal((sigHeaders["x-amz-content-sha256"] ?? "").length, 64);

      const router = new S3ArtifactRouter({
        bucket: "open-factory-artifacts",
        region: "us-east-1",
        endpoint: "https://minio.local:9000",
        accessKeyId: "minioadmin",
        secretAccessKey: "minioadmin",
        cacheDir: tmpDir,
        fetchImpl: mockFetch,
      });

      const ref = await router.put("spec.md", "# Hello S3 CAS\n", "text/markdown");
      assert.equal(objects.size, 1);
      assert.ok(authHeaders[0]!.startsWith("AWS4-HMAC-SHA256 "));

      // Clear local cache to force a true remote GET from S3
      await rm(router.resolveLocalPath(ref), { force: true });
      const fetched = await router.get(ref);
      assert.equal(fetched.toString("utf8"), "# Hello S3 CAS\n");

      // Tamper with remote S3 blob + evict local cache -> must fail closed on sha256 mismatch
      const [onlyKey] = objects.keys();
      objects.set(onlyKey!, Buffer.from("CORRUPTED DATA", "utf8"));
      await rm(router.resolveLocalPath(ref), { force: true });
      await assert.rejects(() => router.get(ref), /S3 CAS integrity violation/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("v0.5 Sigstore DSSE v0.3 Attestation Bundle", () => {
  it("exports verifiable Sigstore v0.3 bundle and rejects tampered payload", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-sigstore-test-"));
    try {
      const signer = LedgerSigner.loadOrCreate(tmpDir);
      const att = signer.signEvalSummary(
        "run_sig1",
        "verify",
        [
          {
            name: "patch.diff",
            digest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            sizeBytes: 100,
            mediaType: "text/x-diff",
            casUri: "cas://sha256/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          },
        ],
        {
          runId: "run_sig1",
          stepId: "verify",
          verifier: "testcontainers",
          holdoutSuite: "./tests",
          iteration: 1,
          passed: true,
          passRate: 1,
          metrics: { tests: 5 },
        },
      );

      const bundle = signer.exportSigstoreBundle(att);
      assert.equal(bundle.mediaType, "application/vnd.dev.sigstore.bundle.v0.3+json");
      assert.equal(bundle.dsseEnvelope.payloadType, "application/vnd.in-toto+json");
      assert.equal(verifyDsseEnvelope(bundle.dsseEnvelope, signer.getPublicKey()), true);

      // Tamper with base64 payload -> signature verification must fail
      const tampered = {
        ...bundle.dsseEnvelope,
        payload: Buffer.from('{"tampered":true}', "utf8").toString("base64"),
      };
      assert.equal(verifyDsseEnvelope(tampered, signer.getPublicKey()), false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("v0.5 Out-of-Process JSON-RPC 2.0 Polyglot Plugin Host", () => {
  it("loads external gate & publisher executables over stdio and runs them in WorkflowEngine", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-rpc-plugin-"));
    const pluginScript = path.join(tmpDir, "polyglot-plugin.mjs");

    // Minimal external plugin implementing both gate.evaluate and publisher.publish over JSON-RPC 2.0 stdio
    await writeFile(
      pluginScript,
      `
import readline from "node:readline";
const role = process.argv[2] || "publisher";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  let result;
  if (req.method === "spi.handshake") {
    result = { spiVersion: "v1alpha1", name: role === "gate" ? "rpc-gate" : "rpc-pub", capabilities: ["polyglot.rpc"] };
  } else if (req.method === "gate.evaluate") {
    result = { verdict: "ALLOW", violations: [] };
  } else if (req.method === "publisher.publish") {
    result = { publishId: "rpc_pub_42", url: "https://example.invalid/pr/42", summary: "Published via JSON-RPC plugin" };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
});
`,
      "utf8",
    );

    const registry = await loadExternalPlugins(
      [
        {
          kind: "gate",
          name: "rpc-gate",
          transport: "stdio-jsonrpc",
          command: [process.execPath, pluginScript, "gate"],
          env: {},
        },
        {
          kind: "publisher",
          name: "rpc-pub",
          transport: "stdio-jsonrpc",
          command: [process.execPath, pluginScript, "publisher"],
          env: {},
        },
      ],
      tmpDir,
    );

    try {
      const rpcGate = registry.gates.find((g) => g.handshake.name === "rpc-gate");
      assert.ok(rpcGate);
      assert.ok(registry.publishers.has("rpc-pub"));

      const gateBroker = new GateBroker([new BuiltinGateEvaluator(), rpcGate]);
      const engine = new WorkflowEngine({
        stateDir: path.join(tmpDir, ".factory"),
        workspaceRoot: tmpDir,
        gateBroker,
        plugins: {
          sandboxes: new Map([["inline-mock", makeInlineSandbox({ withSnapshot: true })]]),
          workers: new Map(),
          verifiers: new Map(),
          publishers: new Map([["rpc-pub", registry.publishers.get("rpc-pub")!]]),
        },
      });

      const gateManifest: GateManifest = {
        apiVersion: "factory.oss/v1alpha1",
        kind: "Gate",
        metadata: { name: "ext-policy-gate", labels: {} },
        spec: {
          selector: { matchPublisher: "external-pr" },
          engine: "rpc-gate",
          requiredPredicates: [],
          rules: [],
        },
      };

      const ir: CanonicalIR = {
        irVersion: "v1alpha1",
        pinnedDigests: {},
        gates: [gateManifest],
        factory: {
          apiVersion: "factory.oss/v1alpha1",
          kind: "Factory",
          metadata: { name: "polyglot-factory", labels: {} },
          config: {
            sandboxes: {
              s1: {
                driver: "inline-mock",
                image: "mock:latest",
                egress: "deny-all",
                env: {},
              },
            },
            workflow: {
              budget: { maxCostUsd: 5.0, enforceProxyMetering: true },
              steps: [
                {
                  id: "code",
                  kind: "work",
                  sandbox: "s1",
                  worker: "mock-worker",
                  inputs: ["task"],
                  outputs: ["patch"],
                },
              ],
            },
            triggers: [],
            publishers: [
              {
                name: "external-pr",
                driver: "rpc-pub",
                requireGates: ["ext-policy-gate"],
                options: {},
              },
            ],
          },
        },
      };

      try {
        const summary = await engine.run(ir, makeTask(), { allowUnsafeLocal: true });
        assert.equal(summary.run.status, "SUCCEEDED");
        assert.equal(summary.gateVerdict, "ALLOW");
        assert.equal(summary.publications[0]?.publishId, "rpc_pub_42");
        // Verify sandbox.snapshot captured warm snapshot ref
        assert.ok(summary.artifacts["code.__snapshot"]);
        // Verify proxy metering was recorded in signed agent-trace attestation
        const atts = engine.store.getAttestations(summary.run.id);
        const agentTrace = atts.find((a) => a.statement.predicateType === "https://factory.oss/agent-trace/v1");
        assert.ok(agentTrace);
        assert.equal(
          (agentTrace.statement.predicate as { usage: { metering: string } }).usage.metering,
          "control-plane-proxy",
        );
      } finally {
        engine.store.close();
      }
    } finally {
      await registry.closeAll();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("v0.5 Lifecycle Hooks & Resume Response Payloads", () => {
  it("fires beforeRun/beforeStep/afterStep/onAwaitingHuman/afterRun hooks and persists resume answers into CAS", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-hooks-resume-"));
    const webhookEvents: string[] = [];
    const hookLogPath = path.join(tmpDir, "hook-log.jsonl");
    const hookScript = path.join(tmpDir, "log-hook.mjs");

    await writeFile(
      hookScript,
      `
import { appendFileSync, readFileSync } from "node:fs";
const payload = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(hookLogPath)}, payload.trim() + "\\n");
`,
      "utf8",
    );

    const mockWebhookFetch: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { event: string };
      webhookEvents.push(parsed.event);
      return new Response("ok", { status: 200 });
    };

    let sawAnswersInImplementStep = "";
    const sandbox = makeInlineSandbox({
      onExec: async (req) => {
        if (req.handle.id.includes("implement")) {
          const answersPath = path.join(req.inputDir, "answers.json");
          sawAnswersInImplementStep = await readFile(answersPath, "utf8");
        }
      },
    });

    const approver: WorkerDriver = {
      handshake: { spiVersion: SPI_VERSION, name: "manual-approval", capabilities: ["worker.async-human"] },
      async execute() {
        return {
          outcome: "AWAITING_HUMAN",
          resumeToken: "tok_answers_1",
          outputs: [],
          trace: { workerId: "manual-approval", exitCode: 0 },
          usage: { durationMs: 0, metering: "worker-reported" },
        };
      },
    };

    const engine = new WorkflowEngine({
      stateDir: path.join(tmpDir, ".factory"),
      workspaceRoot: tmpDir,
      hookRunner: new HookRunner(tmpDir, mockWebhookFetch),
      plugins: {
        sandboxes: new Map([["inline-mock", sandbox]]),
        workers: new Map([["manual-approval", approver]]),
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
        metadata: { name: "hooks-resume-factory", labels: {} },
        config: {
          hooks: {
            beforeRun: [{ name: "log-start", run: [process.execPath, hookScript], continueOnError: false }],
            beforeStep: [{ name: "wh-before-step", webhook: "https://hooks.local/step", continueOnError: false }],
            afterStep: [{ name: "wh-after-step", webhook: "https://hooks.local/step", continueOnError: false }],
            onRetry: [],
            onAwaitingHuman: [{ name: "wh-pause", webhook: "https://hooks.local/pause", continueOnError: false }],
            onGateDeny: [],
            onFailure: [],
            afterRun: [{ name: "log-end", run: [process.execPath, hookScript], continueOnError: false }],
          },
          sandboxes: {
            s1: {
              driver: "inline-mock",
              image: "mock:latest",
              egress: "deny-all",
              env: {},
            },
          },
          workflow: {
            steps: [
              {
                id: "clarify",
                kind: "approve",
                worker: "manual-approval",
                prompt: "Which OAuth provider?",
                inputs: ["task"],
              },
              {
                id: "implement",
                kind: "work",
                sandbox: "s1",
                worker: "mock-worker",
                inputs: ["task", "clarify.answers"],
                outputs: ["patch"],
              },
            ],
          },
          triggers: [],
          publishers: [],
        },
      },
    };

    try {
      // 1. Run pauses at approve step and fires onAwaitingHuman hook
      const paused = await engine.run(ir, makeTask("task-qa"), { allowUnsafeLocal: true });
      assert.equal(paused.run.status, "AWAITING_HUMAN");
      assert.equal(paused.run.resumeToken, "tok_answers_1");
      assert.ok(webhookEvents.includes("onAwaitingHuman"));

      // 2. Resume with structured Q&A responsePayload -> persisted in CAS and mounted into implement step
      const resumed = await engine.resume(paused.run.id, "tok_answers_1", true, {
        responsePayload: { oauthProvider: "Okta", requirePkce: true },
        allowUnsafeLocal: true,
      });
      assert.equal(resumed.run.status, "SUCCEEDED");
      assert.deepEqual(JSON.parse(sawAnswersInImplementStep), {
        oauthProvider: "Okta",
        requirePkce: true,
      });

      const loggedLines = (await readFile(hookLogPath, "utf8"))
        .trim()
        .split("\n")
        .map((l) => (JSON.parse(l) as { event: string }).event);
      assert.deepEqual(loggedLines, ["beforeRun", "afterRun"]);
    } finally {
      engine.store.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks a step fail-closed when a beforeStep hook with continueOnError=false exits non-zero", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-hook-block-"));
    const engine = new WorkflowEngine({
      stateDir: path.join(tmpDir, ".factory"),
      workspaceRoot: tmpDir,
      plugins: {
        sandboxes: new Map([["inline-mock", makeInlineSandbox()]]),
        workers: new Map(),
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
        metadata: { name: "hook-block-factory", labels: {} },
        config: {
          hooks: {
            beforeRun: [],
            beforeStep: [
              {
                name: "deny-code-step",
                matchSteps: ["code"],
                run: [process.execPath, "-e", "process.stderr.write('policy blocked'); process.exit(2)"],
                continueOnError: false,
              },
            ],
            afterStep: [],
            onRetry: [],
            onAwaitingHuman: [],
            onGateDeny: [],
            onFailure: [],
            afterRun: [],
          },
          sandboxes: {
            s1: {
              driver: "inline-mock",
              image: "mock:latest",
              egress: "deny-all",
              env: {},
            },
          },
          workflow: {
            steps: [
              {
                id: "code",
                kind: "work",
                sandbox: "s1",
                worker: "mock-worker",
                inputs: ["task"],
                outputs: ["patch"],
              },
            ],
          },
          triggers: [],
          publishers: [],
        },
      },
    };

    try {
      const summary = await engine.run(ir, makeTask("task-blocked"));
      assert.equal(summary.run.status, "FAILED");
      assert.match(summary.run.errorMessage ?? "", /deny-code-step/);
    } finally {
      engine.store.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
