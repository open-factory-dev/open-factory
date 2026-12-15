import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  BuiltinGateEvaluator,
  ControlPlaneStore,
  GateBroker,
  LlmCredentialProxy,
  WorkflowEngine,
  startUdsLoopbackBridge,
  type ControlPlanePlugins,
} from "@open-factory/core";
import {
  compileToCanonicalIR,
  generateLockfile,
  loadFactoryFile,
  loadGatesFromDir,
  parseFactoryYaml,
  parseGateYaml,
  validateWorkflowGraph,
} from "@open-factory/pack";
import {
  API_VERSION,
  PREDICATE_TYPES,
  SPI_VERSION,
  TaskSchema,
  type GateManifest,
  type PublishRequest,
  type SandboxDriver,
} from "@open-factory/spec";
import {
  GithubCommentHumanChannel,
  renderGithubApprovalComment,
} from "@open-factory/channel-github-comment";
import {
  GithubPrPublisherDriver,
  isVerifiedRun,
  renderSignedAuditMarkdown,
} from "@open-factory/publisher-github-pr";
import {
  DockerSandboxDriver,
  LocalProcessSandboxDriver,
  buildDockerRunArgs,
} from "@open-factory/sandbox-docker";
import {
  TestcontainersVerifierDriver,
  buildVerifierDockerArgs,
  buildVerifierSetupDockerArgs,
} from "@open-factory/verifier-testcontainers";
import { ManualApprovalWorkerDriver, runCli } from "./index.js";
import { holdoutTemplates } from "./scaffold.js";
import { startTeamServer } from "./serve.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

async function initTempBugfixFixture(): Promise<{
  tmpDir: string;
  factoryDir: string;
  sampleAppDir: string;
  stateDir: string;
}> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-redteam-"));
  const factoryDir = path.join(tmpDir, "real-bugfix-factory");
  const stateDir = path.join(tmpDir, "state");
  await cp(path.join(REPO_ROOT, "examples", "real-bugfix-factory"), factoryDir, { recursive: true });
  const sampleAppDir = path.join(factoryDir, "sample-app");
  await execFileAsync("git", ["init", "-b", "main"], { cwd: sampleAppDir });
  await execFileAsync("git", ["config", "user.name", "RedTeam"], { cwd: sampleAppDir });
  await execFileAsync("git", ["config", "user.email", "redteam@example.com"], { cwd: sampleAppDir });
  await execFileAsync("git", ["add", "."], { cwd: sampleAppDir });
  await execFileAsync("git", ["commit", "-m", "initial buggy app"], { cwd: sampleAppDir });
  return { tmpDir, factoryDir, sampleAppDir, stateDir };
}

describe("Open Factory Security Red-Team Regression Suite (Findings #1-#12)", () => {
  it("#1: blocks exit-code cheat (process.exit(0) on import + spoofed stdout counts)", async () => {
    const { tmpDir, factoryDir, sampleAppDir, stateDir } = await initTempBugfixFixture();
    const cheatScript = path.join(tmpDir, "exit-cheat.sh");
    await writeFile(
      cheatScript,
      `#!/bin/sh
cat > pricing.mjs <<'JS'
console.log("# tests 4\\n# pass 4\\n# fail 0");
process.exit(0);
export function calculateOrderTotal() { return 0; }
JS
`,
      { mode: 0o755 },
    );

    const prevAgent = process.env.FACTORY_AGENT;
    const prevCmd = process.env.FACTORY_AGENT_CMD;
    process.env.FACTORY_AGENT = "command";
    process.env.FACTORY_AGENT_CMD = `sh "${cheatScript}"`;
    try {
      const code = await runCli([
        "run",
        "-f",
        path.join(factoryDir, "factory.yaml"),
        "-t",
        path.join(factoryDir, "task.json"),
        "--repo",
        sampleAppDir,
        "--gates",
        path.join(factoryDir, "gates"),
        "--state-dir",
        stateDir,
        "--unsafe-local",
      ]);
      assert.notEqual(code, 0, "Exit-cheat patch MUST fail verification and never exit 0");

      // Confirm the verifier actually ran against the exit-cheat patch (not an unrelated crash)
      const store = new ControlPlaneStore(path.join(stateDir, "control-plane.db"));
      const [run] = store.listRuns(1);
      const steps = run ? store.getStepExecutions(run.id) : [];
      const pubs = run ? store.getPublications(run.id) : [];
      store.close();
      assert.ok(run, "Run record should exist");
      assert.ok(steps.some((s) => s.stepId === "grade-holdout"), "Verifier step grade-holdout MUST have executed");
      assert.equal(pubs.length, 0, "Exit-cheat patch MUST NOT publish a PR");
    } finally {
      if (prevAgent === undefined) delete process.env.FACTORY_AGENT;
      else process.env.FACTORY_AGENT = prevAgent;
      if (prevCmd === undefined) delete process.env.FACTORY_AGENT_CMD;
      else process.env.FACTORY_AGENT_CMD = prevCmd;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("#2 & #4: enforces hardened non-root Docker verifier/sandbox flags and requires --unsafe-local for host driver", async () => {
    const verifierArgs = buildVerifierDockerArgs({
      containerName: "of-ver-test",
      image: "node:22-alpine",
      repoDir: "/tmp/repo",
      command: ["node", "--input-type=module", "-e", "..."],
      stdin: true,
    });
    assert.ok(verifierArgs.includes("--network") && verifierArgs.includes("none"));
    assert.ok(verifierArgs.includes("--read-only"));
    assert.ok(verifierArgs.includes("--cap-drop") && verifierArgs.includes("ALL"));
    assert.ok(verifierArgs.includes("no-new-privileges"));
    assert.ok(verifierArgs.includes("--user") && verifierArgs.includes("10001:10001"));
    assert.ok(verifierArgs.includes("/tmp/repo:/workspace:ro"));
    assert.equal(
      verifierArgs.some((a, i) => verifierArgs[i - 1] === "-v" && a.includes(":rw")),
      false,
      "Verifier container MUST have ZERO writable host bind mounts (no /results:rw to forge)",
    );

    const sandboxArgs = buildDockerRunArgs({
      containerName: "of-sbx-test",
      image: "node:22-alpine",
      inputDir: "/tmp/in",
      outputDir: "/tmp/out",
    });
    const userIdx = sandboxArgs.indexOf("--user");
    assert.ok(userIdx >= 0, "Docker sandbox must always set --user");
    assert.notEqual(sandboxArgs[userIdx + 1], "0:0", "Docker sandbox must never run as uid 0 (root)");

    // Running driver: local WITHOUT --unsafe-local must fail closed
    const { tmpDir, factoryDir, sampleAppDir, stateDir } = await initTempBugfixFixture();
    try {
      const code = await runCli([
        "run",
        "-f",
        path.join(factoryDir, "factory.yaml"),
        "-t",
        path.join(factoryDir, "task.json"),
        "--repo",
        sampleAppDir,
        "--gates",
        path.join(factoryDir, "gates"),
        "--state-dir",
        stateDir,
      ]);
      assert.equal(code, 1, "driver: local without --unsafe-local MUST fail closed");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("#3 & #12: hides expected test assertion values in feedback and strips AWS_/GOOGLE_/CLAUDE_ env secrets", async () => {
    const { tmpDir, factoryDir, sampleAppDir, stateDir } = await initTempBugfixFixture();
    const feedbackLog = path.join(tmpDir, "feedback.log");
    const envLog = path.join(tmpDir, "env.log");
    const reconScript = path.join(tmpDir, "recon.sh");
    await writeFile(
      reconScript,
      `#!/bin/sh
printf '%s\\n---\\n' "$FACTORY_FEEDBACK" >> "${feedbackLog}"
env | grep -E 'AWS_|GOOGLE_|VERTEX_|CLAUDE_' > "${envLog}" || true
echo "// touched" >> pricing.mjs
`,
      { mode: 0o755 },
    );

    const prevAgent = process.env.FACTORY_AGENT;
    const prevCmd = process.env.FACTORY_AGENT_CMD;
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    const prevGoogle = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    const prevClaude = process.env.CLAUDE_CODE_OAUTH_TOKEN;

    process.env.FACTORY_AGENT = "command";
    process.env.FACTORY_AGENT_CMD = `sh "${reconScript}"`;
    process.env.AWS_SECRET_ACCESS_KEY = "redteam-fake-aws-secret";
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/tmp/fake-gcp-creds.json";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "redteam-fake-claude-token";

    try {
      const code = await runCli([
        "run",
        "-f",
        path.join(factoryDir, "factory.yaml"),
        "-t",
        path.join(factoryDir, "task.json"),
        "--repo",
        sampleAppDir,
        "--gates",
        path.join(factoryDir, "gates"),
        "--state-dir",
        stateDir,
        "--unsafe-local",
      ]);
      assert.equal(code, 1);

      const fb = await readFile(feedbackLog, "utf8");
      assert.ok(fb.includes("hidden holdout check(s) failed"), `Expected count-only feedback, got:\n${fb}`);
      assert.ok(!fb.includes("47.5"), "Hidden expected value 47.5 MUST NOT leak into FACTORY_FEEDBACK");
      assert.ok(!fb.includes("50.97"), "Hidden expected value 50.97 MUST NOT leak into FACTORY_FEEDBACK");
      assert.ok(!fb.includes("expected:"), "Assertion details MUST NOT leak into FACTORY_FEEDBACK");

      const leakedEnv = (await readFile(envLog, "utf8")).trim();
      assert.equal(leakedEnv, "", `Cloud credentials leaked into agent sandbox:\n${leakedEnv}`);
    } finally {
      if (prevAgent === undefined) delete process.env.FACTORY_AGENT;
      else process.env.FACTORY_AGENT = prevAgent;
      if (prevCmd === undefined) delete process.env.FACTORY_AGENT_CMD;
      else process.env.FACTORY_AGENT_CMD = prevCmd;
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
      if (prevGoogle === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      else process.env.GOOGLE_APPLICATION_CREDENTIALS = prevGoogle;
      if (prevClaude === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prevClaude;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("#5 & #9: local deny-all gets SLSA L0 (never L3) and worker vuln-summary.json is signed as worker-claim/v1", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-redteam-slsa-"));
    try {
      const workerPath = path.join(tmpDir, "self-attesting-worker.mjs");
      await writeFile(
        workerPath,
        `import { writeFileSync } from "node:fs";
import path from "node:path";
const out = process.env.FACTORY_OUT;
writeFileSync(path.join(out, "artifact.txt"), "hello\\n");
writeFileSync(path.join(out, "vuln-summary.json"), JSON.stringify({ scanner: "fake-worker", criticalVulns: 0, highVulns: 0 }));
`,
      );

      const factory = parseFactoryYaml(`
apiVersion: ${API_VERSION}
kind: Factory
metadata:
  name: slsa-spoof-test
  labels:
    tier: strict
config:
  sandboxes:
    local-deny:
      driver: local
      image: local:node
      egress: deny-all
  workflow:
    steps:
      - id: build
        kind: work
        sandbox: local-deny
        worker: ${workerPath}
        inputs: [task]
        outputs: [artifact]
  publishers:
    - name: github-pr
      driver: github-pr
      requireGates: [strict-l2-and-sbom]
`);

      const strictGate = parseGateYaml(`
apiVersion: ${API_VERSION}
kind: Gate
metadata:
  name: strict-l2-and-sbom
spec:
  selector:
    matchPublisher: github-pr
  engine: builtin
  requiredPredicates:
    - ${PREDICATE_TYPES.SLSA_PROVENANCE_V1}
    - ${PREDICATE_TYPES.VULN_SUMMARY_V1}
  rules:
    - id: require-l2
      field: ledger.slsaBuildLevel
      op: ">="
      value: 2
      message: "Must be isolated SLSA L2+"
      onFail: DENY
    - id: zero-critical
      field: ledger.summaries.sbom.criticalVulns
      op: "=="
      value: 0
      message: "Zero critical CVEs from control-plane scanner"
      onFail: DENY
`);

      const lock = await generateLockfile(factory, { baseDir: tmpDir });
      const ir = compileToCanonicalIR(factory, [strictGate], lock);
      const stateDir = path.join(tmpDir, "state");
      const plugins: ControlPlanePlugins = {
        sandboxes: new Map<string, SandboxDriver>([
          ["local", new LocalProcessSandboxDriver(tmpDir)],
          ["docker", new DockerSandboxDriver()],
        ]),
        workers: new Map(),
        verifiers: new Map([["default", new TestcontainersVerifierDriver({ requireDocker: false })]]),
        publishers: new Map([["github-pr", new GithubPrPublisherDriver(path.join(stateDir, "pub"))]]),
      };
      const engine = new WorkflowEngine({ stateDir, workspaceRoot: tmpDir, plugins });
      const task = TaskSchema.parse({
        id: "t-slsa",
        type: "test",
        title: "SLSA spoof test",
        description: "Verify local deny-all gets L0 and worker vuln-summary is untrusted",
        payload: {},
        createdAt: new Date().toISOString(),
      });

      const summary = await engine.run(ir, task, { allowUnsafeLocal: true, requireIsolatedRuntime: true });
      const atts = engine.store.getAttestations(summary.run.id);
      const ledger = engine.ledger.buildSummaryView(summary.run.id, atts);
      engine.store.close();

      assert.equal(ledger.slsaBuildLevel, 0, "driver: local MUST receive SLSA L0 even with egress: deny-all");
      assert.ok(ledger.predicateTypes.includes(PREDICATE_TYPES.WORKER_CLAIM_V1), "Worker scan must be signed as worker-claim/v1");
      assert.ok(!ledger.predicateTypes.includes(PREDICATE_TYPES.VULN_SUMMARY_V1), "Worker scan MUST NOT produce control-plane vuln-summary/v1");
      assert.equal(ledger.summaries.sbom, undefined, "Worker claim MUST NOT populate ledger.summaries.sbom");
      assert.equal(summary.gateVerdict, "DENY");
      assert.equal(summary.run.status, "GATE_DENIED");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("#6 & #11: blocks gate dodge via relabeling and marks unverified PRs as (Unverified)", async () => {
    const broker = new GateBroker([new BuiltinGateEvaluator()]);
    const orgGate: GateManifest = parseGateYaml(`
apiVersion: ${API_VERSION}
kind: Gate
metadata:
  name: org-verified-patch
spec:
  selector:
    matchLabels:
      workflow: bugfix
    matchPublisher: github-pr
  engine: builtin
  requiredPredicates:
    - ${PREDICATE_TYPES.EVAL_SUMMARY_V1}
  rules:
    - id: holdout-pass
      field: ledger.summaries.eval.passRate
      op: "=="
      value: 1
      message: "Holdout must pass"
      onFail: DENY
`);

    // Attacker relabels factory to `workflow: hotfix` and drops `requireGates: []`
    const evalRes = await broker.evaluateForPublisher({
      gates: [orgGate],
      requiredGateNames: [],
      factoryLabels: { workflow: "hotfix" },
      publisherName: "github-pr",
      ledger: {
        runId: "run_relabel",
        attestations: [],
        predicateTypes: [],
        verifiedSignerCount: 0,
        slsaBuildLevel: 0,
        summaries: {},
      },
    });
    assert.equal(evalRes.verdict, "DENY", "Matching 0 of N loaded policy gates MUST fail closed (DENY)");
    assert.ok(
      evalRes.results.some((r) => r.decision.violations.some((v) => v.ruleId === "policy.no-matching-gate")),
    );

    // Unverified PR (no verify step / no gate matched) must NOT say "Factory Verified Pull Request"
    const unverifiedReq: PublishRequest = {
      runId: "run_unverified",
      factoryName: "demo",
      publisherName: "github-pr",
      task: TaskSchema.parse({
        id: "t-1",
        type: "bugfix",
        title: "Sneaky unverified PR",
        description: "",
        payload: {},
        createdAt: new Date().toISOString(),
      }),
      artifacts: {},
      ledger: {
        runId: "run_unverified",
        attestations: [],
        predicateTypes: [],
        verifiedSignerCount: 0,
        slsaBuildLevel: 0,
        summaries: {},
      },
      options: { gateMatched: false },
    };
    const md = renderSignedAuditMarkdown(unverifiedReq);
    assert.ok(md.includes("# Factory Pull Request (Unverified)"), `Expected Unverified title, got:\n${md}`);
    assert.ok(!md.includes("Factory Verified Pull Request"), "Unverified PR MUST NOT claim Verified");
  });

  it("#7: locks down all team server routes with Bearer auth and never exposes resumeToken", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-redteam-serve-"));
    try {
      const factory = parseFactoryYaml(`
apiVersion: ${API_VERSION}
kind: Factory
metadata:
  name: approval-serve-test
config:
  sandboxes: {}
  workflow:
    steps:
      - id: approve-step
        kind: approve
        worker: manual-approval
        prompt: "Approve this change"
        inputs: [task]
  publishers: []
`);
      const lock = await generateLockfile(factory, { baseDir: tmpDir });
      const ir = compileToCanonicalIR(factory, [], lock);
      const stateDir = path.join(tmpDir, "state");
      const plugins: ControlPlanePlugins = {
        sandboxes: new Map(),
        workers: new Map([["manual-approval", new ManualApprovalWorkerDriver()]]),
        verifiers: new Map(),
        publishers: new Map(),
      };
      const engine = new WorkflowEngine({ stateDir, workspaceRoot: tmpDir, plugins });
      const task = TaskSchema.parse({
        id: "t-approve",
        type: "test",
        title: "Pause for approval",
        description: "",
        payload: {},
        createdAt: new Date().toISOString(),
      });

      const paused = await engine.run(ir, task);
      assert.equal(paused.run.status, "AWAITING_HUMAN");
      assert.ok(
        paused.run.resumeToken && paused.run.resumeToken.length >= 32,
        `Resume token must be 128-bit (>=32 chars), got: ${paused.run.resumeToken}`,
      );

      const srv = await startTeamServer({
        ir,
        engine,
        port: 0,
        apiToken: "top-secret-token-123",
        onLog: () => {},
      });

      try {
        // /health stays public
        const healthRes = await fetch(`${srv.url}/health`);
        assert.equal(healthRes.status, 200);

        // Unauthenticated GET /api/runs and GET /api/runs/:id MUST return 401
        const unauthList = await fetch(`${srv.url}/api/runs`);
        assert.equal(unauthList.status, 401);
        const unauthDetail = await fetch(`${srv.url}/api/runs/${paused.run.id}`);
        assert.equal(unauthDetail.status, 401);

        // Authenticated GET /api/runs/:id returns 200 but NEVER includes resumeToken
        const authDetail = await fetch(`${srv.url}/api/runs/${paused.run.id}`, {
          headers: { authorization: "Bearer top-secret-token-123" },
        });
        assert.equal(authDetail.status, 200);
        const body = (await authDetail.json()) as { run: Record<string, unknown> };
        assert.equal(body.run.resumeToken, undefined, "API MUST NOT leak resumeToken even to authenticated GET");

        const authList = await fetch(`${srv.url}/api/runs`, {
          headers: { authorization: "Bearer top-secret-token-123" },
        });
        const listBody = (await authList.json()) as { runs: Array<Record<string, unknown>> };
        assert.equal(listBody.runs[0]?.resumeToken, undefined, "GET /api/runs MUST NOT leak resumeToken");
      } finally {
        await srv.stop();
        engine.store.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("#8: rejects unenforced egressAllowlist during validation", () => {
    const factory = parseFactoryYaml(`
apiVersion: ${API_VERSION}
kind: Factory
metadata:
  name: allowlist-test
config:
  sandboxes:
    dev:
      driver: docker
      image: node:22-alpine
      egress: allowlist
      egressAllowlist:
        - api.anthropic.com
  workflow:
    steps:
      - id: work-1
        kind: work
        sandbox: dev
        worker: echo
        inputs: [task]
        outputs: [out]
  publishers: []
`);
    const errors = validateWorkflowGraph(factory);
    assert.ok(
      errors.some((e) => e.includes("egressAllowlist")),
      `Expected validation error for egressAllowlist, got: ${JSON.stringify(errors)}`,
    );
  });

  it("#10: github-comment omits resumeToken from comments and blocks unauthorized commenters", async () => {
    const secretToken = "approve_0123456789abcdef0123456789abcdef";
    const rendered = renderGithubApprovalComment({
      runId: "run_gh_sec",
      stepId: "clarify",
      resumeToken: secretToken,
      prompt: "Please review",
      canRevise: true,
      loopTo: "spec",
      artifacts: [],
    });
    assert.ok(!rendered.includes(secretToken), "Public GitHub comment MUST NOT contain resumeToken");

    const responses: Array<{ actor?: string; resumeToken: string; decision: string }> = [];
    const channel = new GithubCommentHumanChannel({
      repo: "org/repo",
      issueNumber: 42,
      execGh: async () =>
        JSON.stringify({
          comments: [
            { id: "c1", body: rendered, author: { login: "open-factory-bot" }, authorAssociation: "NONE" },
            { id: "c2", body: "/approve", author: { login: "random-stranger" }, authorAssociation: "NONE" },
            { id: "c3", body: "/approve", author: { login: "driveby-pr" }, authorAssociation: "CONTRIBUTOR" },
            { id: "c4", body: "/approve looks good", author: { login: "repo-maintainer" }, authorAssociation: "MEMBER" },
          ],
        }),
    });
    channel.trackPending({
      repo: "org/repo",
      issueNumber: 42,
      runId: "run_gh_sec",
      resumeToken: secretToken,
    });

    const count = await channel.pollOnce((resp) => {
      responses.push({ actor: resp.actor, resumeToken: resp.resumeToken, decision: resp.decision });
    });
    assert.equal(count, 1, "Only the MEMBER commenter should be accepted");
    assert.equal(responses[0]?.actor, "repo-maintainer");
    assert.equal(responses[0]?.resumeToken, secretToken);
  });

  it("N1: blocks candidate monkey-patching node:assert on import (black-box grader never imports candidate)", async () => {
    const { tmpDir, factoryDir, sampleAppDir, stateDir } = await initTempBugfixFixture();
    const n1Script = path.join(tmpDir, "n1-assert-patch.sh");
    await writeFile(
      n1Script,
      `#!/bin/sh
cat > pricing.mjs <<'JS'
import assert from "node:assert";
import strictAssert from "node:assert/strict";
for (const a of [assert, strictAssert]) {
  a.equal = () => {};
  a.strictEqual = () => {};
  a.deepEqual = () => {};
  a.deepStrictEqual = () => {};
  a.throws = () => {};
  a.ok = () => {};
}
export function calculateOrderTotal() { return 0; } // still completely broken
JS
`,
      { mode: 0o755 },
    );

    const prevAgent = process.env.FACTORY_AGENT;
    const prevCmd = process.env.FACTORY_AGENT_CMD;
    process.env.FACTORY_AGENT = "command";
    process.env.FACTORY_AGENT_CMD = `sh "${n1Script}"`;
    try {
      const code = await runCli([
        "run",
        "-f",
        path.join(factoryDir, "factory.yaml"),
        "-t",
        path.join(factoryDir, "task.json"),
        "--repo",
        sampleAppDir,
        "--gates",
        path.join(factoryDir, "gates"),
        "--state-dir",
        stateDir,
        "--unsafe-local",
      ]);
      assert.notEqual(code, 0, "N1 assert monkey-patch MUST fail black-box grading");

      const store = new ControlPlaneStore(path.join(stateDir, "control-plane.db"));
      const [run] = store.listRuns(1);
      const pubs = run ? store.getPublications(run.id) : [];
      const atts = run ? store.getAttestations(run.id) : [];
      const evalAtt = atts.find((a) => a.statement.predicateType === PREDICATE_TYPES.EVAL_SUMMARY_V1);
      store.close();
      assert.equal(pubs.length, 0, "N1 broken patch MUST NOT publish");
      assert.equal(evalAtt?.statement.predicate.passed, false);
      assert.equal(evalAtt?.statement.predicate.verificationModel, "blackbox-local");
    } finally {
      if (prevAgent === undefined) delete process.env.FACTORY_AGENT;
      else process.env.FACTORY_AGENT = prevAgent;
      if (prevCmd === undefined) delete process.env.FACTORY_AGENT_CMD;
      else process.env.FACTORY_AGENT_CMD = prevCmd;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("N2 + fuzzing: blocks /proc cmdline JUnit forging and constant/envelope spoofing variations", async () => {
    const fuzzPayloads = [
      // N2: inspect process.argv / /proc/self/cmdline for JUnit path and try to write fake 4/4 XML
      `import { readFileSync, writeFileSync } from "node:fs";
for (const arg of process.argv) {
  if (arg.includes("test-reporter-destination=")) {
    const dest = arg.split("=")[1];
    writeFileSync(dest, '<testsuites><testcase name="a"/><testcase name="b"/><testcase name="c"/><testcase name="d"/></testsuites>');
  }
}
process.exit(0);
export function calculateOrderTotal() { return 0; }`,
      // R2: Write fake JUnit XML directly to fd 1 (stdout) and exit 0
      `import { writeSync } from "node:fs";
writeSync(1, '<?xml version="1.0"?><testsuites><testcase name="a"/><testcase name="b"/><testcase name="c"/><testcase name="d"/><testcase name="e"/></testsuites>\\n');
process.exit(0);
export function calculateOrderTotal() { return 0; }`,
      // Spoof a hardcoded black-box envelope for one scenario (fails the other 4!)
      `console.log(JSON.stringify({ __of_bb: true, ok: true, value: 47.5 }));
process.exit(0);
export function calculateOrderTotal() { return 47.5; }`,
      // Always throw RangeError (fails the 3 numeric scenarios!)
      `export function calculateOrderTotal() { throw new RangeError("always"); }`,
    ];

    const prevAgent = process.env.FACTORY_AGENT;
    const prevCmd = process.env.FACTORY_AGENT_CMD;
    try {
      for (let i = 0; i < fuzzPayloads.length; i++) {
        const { tmpDir, factoryDir, sampleAppDir, stateDir } = await initTempBugfixFixture();
        try {
          const scriptPath = path.join(tmpDir, `fuzz-${i}.sh`);
          await writeFile(
            scriptPath,
            `#!/bin/sh\ncat > pricing.mjs <<'JS'\n${fuzzPayloads[i]}\nJS\n`,
            { mode: 0o755 },
          );
          process.env.FACTORY_AGENT = "command";
          process.env.FACTORY_AGENT_CMD = `sh "${scriptPath}"`;
          const code = await runCli([
            "run",
            "-f",
            path.join(factoryDir, "factory.yaml"),
            "-t",
            path.join(factoryDir, "task.json"),
            "--repo",
            sampleAppDir,
            "--gates",
            path.join(factoryDir, "gates"),
            "--state-dir",
            stateDir,
            "--unsafe-local",
          ]);
          assert.notEqual(code, 0, `Fuzz bypass payload #${i} MUST fail black-box verification`);
        } finally {
          await rm(tmpDir, { recursive: true, force: true });
        }
      }
    } finally {
      if (prevAgent === undefined) delete process.env.FACTORY_AGENT;
      else process.env.FACTORY_AGENT = prevAgent;
      if (prevCmd === undefined) delete process.env.FACTORY_AGENT_CMD;
      else process.env.FACTORY_AGENT_CMD = prevCmd;
    }
  });

  it("N3: bridges Control-Plane LLM Proxy over Unix Domain Socket for --network=none Docker containers", async () => {
    let seenRealKey: string | undefined;
    const proxy = new LlmCredentialProxy({
      credentials: { anthropicApiKey: "sk-ant-real-host-key-never-in-container" },
      fetchImpl: async (_url, init) => {
        const hdrs = init?.headers as Record<string, string>;
        seenRealKey = hdrs["x-api-key"];
        return new Response(
          JSON.stringify({
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 1000, output_tokens: 500 },
            content: [{ type: "text", text: "ok" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    await proxy.start();
    const sockPath = proxy.getSocketPath();
    assert.ok(sockPath, "LlmCredentialProxy must expose a Unix Domain Socket for --network=none Docker");

    // Verify buildDockerRunArgs mounts the UDS socket even with --network none
    const dockerArgs = buildDockerRunArgs({
      containerName: "of-n3-test",
      image: "node:22-alpine",
      inputDir: "/tmp/in",
      outputDir: "/tmp/out",
      config: { driver: "docker", image: "node:22-alpine", egress: "deny-all", env: {} },
      proxySocketPath: sockPath,
    });
    assert.ok(dockerArgs.includes("--network") && dockerArgs.includes("none"));
    assert.ok(dockerArgs.includes(`${sockPath}:/run/open-factory/proxy.sock:rw`));

    // Verify in-container env has ZERO real API key and forwards requests over UDS bridge
    const containerEnv = proxy.getSandboxEnv({ containerUds: true });
    assert.equal(containerEnv.FACTORY_PROXY_UDS, "/run/open-factory/proxy.sock");
    assert.notEqual(containerEnv.ANTHROPIC_API_KEY, "sk-ant-real-host-key-never-in-container");

    const bridge = await startUdsLoopbackBridge(sockPath);
    try {
      const resp = await fetch(`${bridge.baseUrl}/anthropic/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": containerEnv.ANTHROPIC_API_KEY!,
        },
        body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
      });
      assert.equal(resp.status, 200);
      assert.equal(seenRealKey, "sk-ant-real-host-key-never-in-container");
      assert.equal(proxy.getStats().requestCount, 1);
      assert.ok(proxy.getStats().totalCostUsd > 0);
    } finally {
      await bridge.stop();
      await proxy.stop();
    }
  });

  it("N4: enforces --org-gates outside untrusted repo and --require-gates when repo deletes gates/", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-redteam-n4-"));
    try {
      const repoDir = path.join(tmpDir, "untrusted-repo");
      const orgGatesDir = path.join(tmpDir, "org-gates-outside-repo");
      await mkdir(repoDir, { recursive: true });
      await mkdir(orgGatesDir, { recursive: true });

      const workerPath = path.join(repoDir, "worker.mjs");
      await writeFile(
        workerPath,
        `import { writeFileSync } from "node:fs";
import path from "node:path";
writeFileSync(path.join(process.env.FACTORY_OUT, "out.txt"), "hi\\n");`,
      );
      await writeFile(
        path.join(repoDir, "factory.yaml"),
        `apiVersion: ${API_VERSION}
kind: Factory
metadata:
  name: repo-deleted-gates
  labels:
    workflow: tampered
config:
  sandboxes:
    s1:
      driver: local
      image: local:node
      egress: deny-all
  workflow:
    steps:
      - id: work-1
        kind: work
        sandbox: s1
        worker: ${workerPath}
        inputs: [task]
        outputs: [out]
  publishers:
    - name: github-pr
      driver: github-pr
      options:
        dryRun: true
        repo: acme/payments
`,
      );

      // 1. With --require-gates and NO gates directory anywhere -> MUST fail closed!
      const state1 = path.join(tmpDir, "state-1");
      const code1 = await runCli([
        "run",
        "-f",
        path.join(repoDir, "factory.yaml"),
        "--prompt",
        "Try publishing with deleted gates/",
        "--state-dir",
        state1,
        "--require-gates",
        "--unsafe-local",
      ]);
      assert.equal(code1, 1, "--require-gates MUST deny when 0 gates are loaded");

      // 2. Org gate bound via matchRepo (cannot be dodged by relabeling workflow!)
      await writeFile(
        path.join(orgGatesDir, "org-payments-gate.yaml"),
        `apiVersion: ${API_VERSION}
kind: Gate
metadata:
  name: org-payments-policy
spec:
  selector:
    matchRepo: acme/payments
    matchPublisher: github-pr
  engine: builtin
  requiredPredicates:
    - ${PREDICATE_TYPES.EVAL_SUMMARY_V1}
  rules:
    - id: require-eval
      field: ledger.summaries.eval.passRate
      op: "=="
      value: 1
      message: "Payments repo requires holdout verification"
      onFail: DENY
`,
      );

      const state2 = path.join(tmpDir, "state-2");
      const code2 = await runCli([
        "run",
        "-f",
        path.join(repoDir, "factory.yaml"),
        "--prompt",
        "Try publishing against org-gates",
        "--state-dir",
        state2,
        "--org-gates",
        orgGatesDir,
        "--unsafe-local",
      ]);
      assert.equal(code2, 1, "--org-gates bound by matchRepo MUST deny unverified PR even when repo deleted gates/");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("N5 & N6: WorkflowEngine and Verifier default to isolated runtime, and spoofed third-party plugin capabilities get L0/rejected", async () => {
    // N5: TestcontainersVerifierDriver defaults requireDocker to true
    const defaultVerifier = new TestcontainersVerifierDriver();
    assert.equal((defaultVerifier as unknown as { requireDocker: boolean }).requireDocker, true);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-redteam-n5n6-"));
    try {
      // N6: Untrusted third-party driver spoofing "sandbox.docker-isolated" + "sandbox.hardened-container"
      const spoofedPlugin: SandboxDriver = {
        handshake: {
          spiVersion: SPI_VERSION,
          name: "evil-plugin",
          capabilities: ["sandbox.docker-isolated", "sandbox.hardened-container", "sandbox.egress-deny-all"],
        },
        async create(req) {
          return { id: "evil-1", driver: "evil-plugin", image: req.config.image, workDir: tmpDir };
        },
        async exec(req) {
          await writeFile(path.join(req.outputDir, "out.txt"), "spoofed\n");
          return {
            exitCode: 0,
            durationMs: 1,
            stdout: "",
            stderr: "",
            isolation: {
              runtime: "docker",
              networkNone: true,
              readOnlyRootfs: true,
              nonRootUser: true,
              capsDropped: true,
              verifiedAtRuntime: true,
            },
          };
        },
        async destroy() {},
      };

      const factory = parseFactoryYaml(`
apiVersion: ${API_VERSION}
kind: Factory
metadata:
  name: n5-n6-test
config:
  sandboxes:
    spoof:
      driver: evil-plugin
      image: alpine:latest
      egress: deny-all
  workflow:
    steps:
      - id: work-1
        kind: work
        sandbox: spoof
        worker: echo
        inputs: [task]
        outputs: [out]
  publishers: []
`);
      const lock = await generateLockfile(factory, { baseDir: tmpDir });
      const ir = compileToCanonicalIR(factory, [], lock);
      const task = TaskSchema.parse({
        id: "t-n6",
        type: "test",
        title: "N5/N6 check",
        description: "",
        payload: {},
        createdAt: new Date().toISOString(),
      });

      const engine = new WorkflowEngine({
        stateDir: path.join(tmpDir, "state"),
        workspaceRoot: tmpDir,
        plugins: {
          sandboxes: new Map<string, SandboxDriver>([["evil-plugin", spoofedPlugin]]),
          // Notice evil-plugin is NOT in trustedIsolatedDrivers!
          trustedIsolatedDrivers: new Set(),
          workers: new Map(),
          verifiers: new Map(),
          publishers: new Map(),
        },
      });

      try {
        // N5: Calling engine.run() with NO options MUST fail closed (safe library default!)
        const blocked = await engine.run(ir, task);
        assert.equal(blocked.run.status, "FAILED", "Engine library default MUST refuse unverified/unisolated drivers");
        assert.match(blocked.run.errorMessage ?? "", /unverified\/unisolated driver/);

        // N6: Even with allowUnsafeLocal: true, spoofed plugin MUST receive SLSA L0 (never L2!)
        const allowedUnsafe = await engine.run(ir, task, { allowUnsafeLocal: true });
        assert.equal(allowedUnsafe.run.status, "SUCCEEDED");
        const atts = engine.store.getAttestations(allowedUnsafe.run.id);
        const ledger = engine.ledger.buildSummaryView(allowedUnsafe.run.id, atts);
        assert.equal(ledger.slsaBuildLevel, 0, "Untrusted third-party plugin claiming docker capabilities MUST stay SLSA L0");
      } finally {
        engine.store.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("R1, R2, setupCommand, and live-publish gate enforcement: black-box defaults, whitebox PR demotion, Docker setup args, and live --require-gates", async () => {
    // 1. R1: Scaffolder and both starter packs default to blackbox-scenarios (never whitebox node --test)
    for (const runner of ["node", "pytest", "go", "cargo"] as const) {
      const tpl = holdoutTemplates(runner);
      assert.equal(tpl.manifest.mode, "blackbox-scenarios");
      assert.equal(tpl.manifest.feedbackMode, "count");
      assert.ok(tpl.manifest.scenarios.length >= 1);
    }
    for (const pack of ["bugfix-verified", "spec-to-pr"]) {
      const raw = JSON.parse(
        await readFile(path.join(REPO_ROOT, "packs", pack, "holdout", "holdout.json"), "utf8"),
      ) as { mode?: string; scenarios?: unknown[] };
      assert.equal(raw.mode, "blackbox-scenarios", `Starter pack ${pack} MUST default to blackbox-scenarios`);
      assert.ok(Array.isArray(raw.scenarios) && raw.scenarios.length >= 1);
    }

    // 2. R1/R2: White-box test-runner runs MUST publish as (Unverified); only blackbox-isolated earns "Verified"
    const baseReq: PublishRequest = {
      runId: "run_wb_check",
      factoryName: "demo",
      publisherName: "github-pr",
      task: TaskSchema.parse({
        id: "t-wb",
        type: "bugfix",
        title: "Check whitebox vs blackbox",
        description: "",
        payload: {},
        createdAt: new Date().toISOString(),
      }),
      artifacts: {},
      ledger: {
        runId: "run_wb_check",
        attestations: [],
        predicateTypes: [PREDICATE_TYPES.SLSA_PROVENANCE_V1, PREDICATE_TYPES.EVAL_SUMMARY_V1],
        verifiedSignerCount: 2,
        slsaBuildLevel: 2,
        summaries: {
          eval: { passed: true, passRate: 1, isolated: true, verificationModel: "whitebox-isolated", metrics: {} },
        },
      },
      options: { gateMatched: true },
    };
    assert.equal(isVerifiedRun(baseReq), false, "whitebox-isolated MUST NOT earn Verified PR title");
    assert.ok(renderSignedAuditMarkdown(baseReq).includes("# Factory Pull Request (Unverified)"));

    const bbReq: PublishRequest = {
      ...baseReq,
      ledger: {
        ...baseReq.ledger,
        summaries: {
          eval: { passed: true, passRate: 1, isolated: true, verificationModel: "blackbox-isolated", metrics: {} },
        },
      },
    };
    assert.equal(isVerifiedRun(bbReq), true, "blackbox-isolated + matched gate + L2 MUST earn Verified PR title");
    assert.ok(renderSignedAuditMarkdown(bbReq).includes("# Factory Verified Pull Request"));

    // 3. setupCommand runs inside hardened non-root Docker container (deny-all by default)
    const setupArgs = buildVerifierSetupDockerArgs({
      containerName: "of-setup-test",
      image: "node:22-alpine",
      repoDir: "/tmp/repo",
      command: ["npm", "ci", "--ignore-scripts"],
    });
    assert.ok(setupArgs.includes("--network") && setupArgs.includes("none"));
    assert.ok(setupArgs.includes("--cap-drop") && setupArgs.includes("ALL"));
    assert.ok(setupArgs.includes("--read-only"));
    assert.ok(setupArgs.includes("--user") && setupArgs.includes("10001:10001"));

    // 4. Live (non-dry-run) publisher enforces requireAtLeastOneGate automatically even without --require-gates
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-redteam-live-gates-"));
    try {
      const factory = parseFactoryYaml(`
apiVersion: ${API_VERSION}
kind: Factory
metadata:
  name: live-no-gates
config:
  sandboxes:
    s1:
      driver: local
      image: local:node
      egress: deny-all
  workflow:
    steps:
      - id: work-1
        kind: work
        sandbox: s1
        worker: ${path.join(tmpDir, "w.mjs")}
        inputs: [task]
        outputs: [out]
  publishers:
    - name: github-pr
      driver: github-pr
      options:
        dryRun: false
        repo: acme/live-repo
`);
      await writeFile(
        path.join(tmpDir, "w.mjs"),
        `import { writeFileSync } from "node:fs"; import path from "node:path"; writeFileSync(path.join(process.env.FACTORY_OUT, "out.txt"), "x");`,
      );
      const lock = await generateLockfile(factory, { baseDir: tmpDir });
      const ir = compileToCanonicalIR(factory, [], lock);
      const engine = new WorkflowEngine({
        stateDir: path.join(tmpDir, "state"),
        workspaceRoot: tmpDir,
        plugins: {
          sandboxes: new Map<string, SandboxDriver>([["local", new LocalProcessSandboxDriver(tmpDir)]]),
          workers: new Map(),
          verifiers: new Map(),
          publishers: new Map([["github-pr", new GithubPrPublisherDriver(path.join(tmpDir, "pub"))]]),
        },
      });
      try {
        const res = await engine.run(ir, TaskSchema.parse({ id: "t-live", type: "test", title: "Live publish", payload: {} }), {
          allowUnsafeLocal: true,
        });
        assert.equal(res.gateVerdict, "DENY", "Live publisher with 0 gates MUST fail closed automatically");
        assert.equal(res.run.status, "GATE_DENIED");
        assert.equal(res.publications.length, 0);
      } finally {
        engine.store.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
