import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ControlPlaneStore } from "@open-factory/core";
import { runCli } from "./index.js";

test("CLI factory run pauses at manual-approval step and factory resume completes publication", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "open-factory-cli-resume-"));
  const stateDir = path.join(dir, ".factory");

  try {
    await writeFile(
      path.join(dir, "worker.mjs"),
      `import { writeFileSync } from "node:fs";
import path from "node:path";
writeFileSync(path.join(process.env.FACTORY_OUT, "artifact.txt"), "hello-approved");
`,
      "utf8",
    );

    await writeFile(
      path.join(dir, "factory.yaml"),
      `apiVersion: factory.oss/v1alpha1
kind: Factory
metadata:
  name: approval-demo
config:
  sandboxes:
    box:
      driver: local
      egress: deny-all
      image: local:node
  workflow:
    steps:
      - id: build
        kind: work
        sandbox: box
        worker: ./worker.mjs
        inputs: [task]
        outputs: [artifact]
      - id: signoff
        kind: approve
        worker: manual-approval
        inputs: [build.artifact]
        prompt: "Approve release?"
  publishers:
    - name: github-pr
      driver: github-pr
      options:
        dryRun: true
`,
      "utf8",
    );

    await writeFile(
      path.join(dir, "task.json"),
      JSON.stringify({ id: "t-approve", type: "release", title: "Release v1", payload: {} }),
      "utf8",
    );

    const runCode = await runCli([
      "run",
      "-f",
      path.join(dir, "factory.yaml"),
      "-t",
      path.join(dir, "task.json"),
      "--state-dir",
      stateDir,
      "--unsafe-local",
    ]);
    assert.equal(runCode, 0);

    const store = new ControlPlaneStore(path.join(stateDir, "control-plane.db"));
    const [pausedRun] = store.listRuns(1);
    store.close();

    assert.ok(pausedRun);
    assert.equal(pausedRun.status, "AWAITING_HUMAN");
    assert.ok(pausedRun.resumeToken);

    const resumeCode = await runCli([
      "resume",
      pausedRun.id,
      "--token",
      pausedRun.resumeToken,
      "--approve",
      "--state-dir",
      stateDir,
      "--unsafe-local",
    ]);
    assert.equal(resumeCode, 0);

    const store2 = new ControlPlaneStore(path.join(stateDir, "control-plane.db"));
    const completed = store2.getRun(pausedRun.id);
    const pubs = store2.getPublications(pausedRun.id);
    store2.close();

    assert.equal(completed?.status, "SUCCEEDED");
    assert.equal(pubs.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
