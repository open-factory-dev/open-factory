import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ControlPlaneStore } from "@open-factory/core";
import { runCli } from "./index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

test("CLI --prompt + plan mode -> approve-plan -> implement (with plan.md) + Verifier setupCommand", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "open-factory-plan-e2e-"));
  const stateDir = path.join(dir, ".factory");
  const holdoutDir = path.join(dir, "holdout");
  const agentScript = path.join(dir, "agent-plan-and-code.mjs");

  await mkdir(holdoutDir, { recursive: true });

  // Holdout with setupCommand creating a marker file that the test asserts exists
  await writeFile(
    path.join(holdoutDir, "holdout.json"),
    JSON.stringify({
      setupCommand: [process.execPath, "-e", "require('fs').writeFileSync('.setup-ran', 'yes')"],
      command: [process.execPath, "--test", ".holdout-tests/check.test.mjs"],
      copyTo: ".holdout-tests",
    }),
    "utf8",
  );

  await writeFile(
    path.join(holdoutDir, "check.test.mjs"),
    `import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { calculateOrderTotal } from "../pricing.mjs";

test("setupCommand ran before tests and pricing.mjs is fixed", () => {
  assert.equal(existsSync(".setup-ran"), true);
  assert.equal(calculateOrderTotal([{ price: 19.99, quantity: 3 }], 15), 50.97);
  assert.throws(() => calculateOrderTotal([{ price: 10, quantity: 1 }], 150), RangeError);
});
`,
    "utf8",
  );

  // Agent script handles both FACTORY_MODE=plan and FACTORY_MODE=implement (reading FACTORY_PLAN)
  await writeFile(
    agentScript,
    `import { writeFileSync } from "node:fs";
if (process.env.FACTORY_MODE === "plan") {
  console.log("# Implementation Plan\\n1. Multiply price * quantity\\n2. Validate couponPercent 0..100\\n3. Round to 2 decimals");
  console.log(JSON.stringify({ model: "planner-v1", costUsd: 0.01 }));
} else {
  if (!process.env.FACTORY_PLAN || !process.env.FACTORY_PLAN.includes("Implementation Plan")) {
    throw new Error("Expected approved plan.md in FACTORY_PLAN!");
  }
  writeFileSync("pricing.mjs", \`export function calculateOrderTotal(items, couponPercent = 0) {
  if (couponPercent < 0 || couponPercent > 100) throw new RangeError("invalid");
  const subtotal = items.reduce((s, i) => s + i.price * i.quantity, 0);
  return Math.round(subtotal * (1 - couponPercent / 100) * 100) / 100;
}
\`);
  console.log(JSON.stringify({ model: "coder-v1", costUsd: 0.02 }));
}
`,
    "utf8",
  );

  const factoryPath = path.join(dir, "factory.yaml");
  await writeFile(
    factoryPath,
    `apiVersion: factory.oss/v1alpha1
kind: Factory
metadata:
  name: plan-and-code-test
config:
  sandboxes:
    agent-box:
      driver: local
      egress: allowlist
      image: local:node
  workflow:
    steps:
      - id: plan
        kind: work
        sandbox: agent-box
        worker: open-factory-coding-agent
        command: ["open-factory-coding-agent", "--mode", "plan"]
        inputs: [task, repo]
        outputs: [plan]
      - id: approve-plan
        kind: approve
        worker: manual-approval
        inputs: [plan.plan]
        prompt: "Approve plan?"
      - id: implement
        kind: work
        sandbox: agent-box
        worker: open-factory-coding-agent
        inputs: [task, repo, plan.plan]
        outputs: [changes]
      - id: grade-holdout
        kind: verify
        verifier: testcontainers
        holdoutSuite: ./holdout
        inputs: [repo, implement.changes]
  publishers:
    - name: github-pr
      driver: github-pr
      options:
        dryRun: true
`,
    "utf8",
  );

  const prevAgent = process.env.FACTORY_AGENT;
  const prevCmd = process.env.FACTORY_AGENT_CMD;
  process.env.FACTORY_AGENT = "command";
  process.env.FACTORY_AGENT_CMD = `${process.execPath} ${agentScript}`;

  try {
    // 1. Run with inline --prompt (no task.json!) -> produces plan.md and pauses at approve-plan
    const runCode = await runCli([
      "run",
      "-f",
      factoryPath,
      "--prompt",
      "Fix pricing.mjs bugs",
      "--repo",
      path.join(repoRoot, "examples", "real-bugfix-factory", "sample-app"),
      "--state-dir",
      stateDir,
      "--unsafe-local",
    ]);
    assert.equal(runCode, 0);

    const store = new ControlPlaneStore(path.join(stateDir, "control-plane.db"));
    const [paused] = store.listRuns(1);
    store.close();
    assert.ok(paused);
    assert.equal(paused.status, "AWAITING_HUMAN");
    assert.ok(paused.resumeToken);

    // 2. Resume after approving plan -> implement receives plan.md -> setupCommand + holdout pass -> PR published
    const resumeCode = await runCli([
      "resume",
      paused.id,
      "--token",
      paused.resumeToken,
      "--approve",
      "--workspace",
      dir,
      "--state-dir",
      stateDir,
      "--unsafe-local",
    ]);
    assert.equal(resumeCode, 0);

    const store2 = new ControlPlaneStore(path.join(stateDir, "control-plane.db"));
    const completed = store2.getRun(paused.id);
    const pubs = store2.getPublications(paused.id);
    store2.close();

    assert.equal(completed?.status, "SUCCEEDED");
    assert.equal(pubs.length, 1);
    const md = await readFile(
      path.join(stateDir, "publications", `${paused.id}-github-pr.md`),
      "utf8",
    );
    assert.match(md, /Holdout Verification:\*\* PASSED \(pass rate: 100\.0%, model: whitebox-local\)/);
    assert.match(md, /## Candidate Patch Diff \(Unverified\)/);
  } finally {
    if (prevAgent === undefined) delete process.env.FACTORY_AGENT;
    else process.env.FACTORY_AGENT = prevAgent;
    if (prevCmd === undefined) delete process.env.FACTORY_AGENT_CMD;
    else process.env.FACTORY_AGENT_CMD = prevCmd;
    await rm(dir, { recursive: true, force: true });
  }
});
