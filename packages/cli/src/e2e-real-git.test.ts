import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WorkflowEngine } from "@open-factory/core";
import { compileToCanonicalIR, loadFactoryFile, loadGatesFromDir, loadTaskFile } from "@open-factory/pack";
import { GithubPrPublisherDriver } from "@open-factory/publisher-github-pr";
import { LocalProcessSandboxDriver } from "@open-factory/sandbox-docker";
import { TestcontainersVerifierDriver } from "@open-factory/verifier-testcontainers";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

test("Real Git repo + coding-agent worker + out-of-band node --test holdout repair loop", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "open-factory-real-git-e2e-"));
  const helperScript = path.join(stateDir, "agent-sim.mjs");

  // Deterministic agent script invoked via FACTORY_AGENT=command:
  // - Attempt 1 fixes quantity + rounding, but forgets RangeError validation
  // - Attempt 2 reads FACTORY_FEEDBACK from the real failed `node --test` holdout run and fixes RangeError!
  await writeFile(
    helperScript,
    `import { writeFileSync } from "node:fs";
const iter = Number(process.env.FACTORY_ITERATION || "1");
const feedback = process.env.FACTORY_FEEDBACK || "";
if (iter >= 2 && (feedback.includes("47.5") || feedback.includes("50.97") || feedback.includes("RangeError"))) {
  throw new Error("Hidden holdout details leaked into FACTORY_FEEDBACK: " + feedback);
}
const fixRangeError = iter >= 2 && feedback.includes("2 of 5 hidden holdout check(s) failed");

const code = fixRangeError
  ? \`export function calculateOrderTotal(items, couponPercent = 0) {
  if (couponPercent < 0 || couponPercent > 100) {
    throw new RangeError("couponPercent must be between 0 and 100");
  }
  let subtotal = 0;
  for (const item of items) {
    subtotal += item.price * item.quantity;
  }
  const total = subtotal * (1 - couponPercent / 100);
  return Math.round(total * 100) / 100;
}
\`
  : \`export function calculateOrderTotal(items, couponPercent = 0) {
  let subtotal = 0;
  for (const item of items) {
    subtotal += item.price * item.quantity;
  }
  const total = subtotal * (1 - couponPercent / 100);
  return Math.round(total * 100) / 100;
}
\`;

writeFileSync("pricing.mjs", code, "utf8");
console.log(JSON.stringify({ model: "test-harness-v1", toolCalls: 2, costUsd: 0.03 }));
`,
    "utf8",
  );

  const prevAgent = process.env.FACTORY_AGENT;
  const prevAgentCmd = process.env.FACTORY_AGENT_CMD;
  process.env.FACTORY_AGENT = "command";
  process.env.FACTORY_AGENT_CMD = `${process.execPath} ${helperScript}`;

  const exampleDir = path.join(repoRoot, "examples", "real-bugfix-factory");
  const factory = await loadFactoryFile(path.join(exampleDir, "factory.yaml"));
  const gates = await loadGatesFromDir(path.join(exampleDir, "gates"));
  const task = await loadTaskFile(path.join(exampleDir, "task.json"));
  const ir = compileToCanonicalIR(factory, gates);

  const pubDir = path.join(stateDir, "publications");
  const verifier = new TestcontainersVerifierDriver();
  const engine = new WorkflowEngine({
    stateDir,
    workspaceRoot: exampleDir,
    plugins: {
      sandboxes: new Map([["local", new LocalProcessSandboxDriver(exampleDir)]]),
      workers: new Map(),
      verifiers: new Map([["testcontainers", verifier]]),
      publishers: new Map([["github-pr", new GithubPrPublisherDriver(pubDir)]]),
    },
  });

  try {
    const summary = await engine.run(ir, task, {
      repoPath: path.join(exampleDir, "sample-app"),
      allowUnsafeLocal: true,
    });

    assert.equal(summary.run.status, "SUCCEEDED");
    assert.equal(summary.gateVerdict, "ALLOW");
    assert.equal(summary.publications.length, 1);

    // Must have run 2 iterations of implement + 2 iterations of grade-holdout
    const steps = engine.store.getStepExecutions(summary.run.id);
    assert.equal(steps.filter((s) => s.stepId === "implement").length, 2);
    assert.equal(steps.filter((s) => s.stepId === "grade-holdout").length, 2);

    // Verify real unified diff and standalone .patch file were published
    const prMdPath = path.join(pubDir, `${summary.run.id}-github-pr.md`);
    const prPatchPath = path.join(pubDir, `${summary.run.id}-github-pr.patch`);
    const prMd = await readFile(prMdPath, "utf8");
    const prPatch = await readFile(prPatchPath, "utf8");

    assert.match(prMd, /## Candidate Patch Diff \(Unverified\)/);
    assert.match(prMd, /SLSA Build Level:\*\* L0 \(untrusted local host\)/);
    assert.match(prMd, /Holdout Verification:\*\* PASSED \(pass rate: 100\.0%, model: blackbox-local\)/);
    assert.match(prPatch, /diff --git a\/pricing\.mjs b\/pricing\.mjs/);
    assert.match(prPatch, /\+  if \(couponPercent < 0 \|\| couponPercent > 100\)/);
  } finally {
    engine.store.close();
    if (prevAgent === undefined) delete process.env.FACTORY_AGENT;
    else process.env.FACTORY_AGENT = prevAgent;
    if (prevAgentCmd === undefined) delete process.env.FACTORY_AGENT_CMD;
    else process.env.FACTORY_AGENT_CMD = prevAgentCmd;
    await rm(stateDir, { recursive: true, force: true });
  }
});
