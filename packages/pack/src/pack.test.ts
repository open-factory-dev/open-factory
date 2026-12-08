import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  compileToCanonicalIR,
  generateLockfile,
  mergeFactoryManifests,
  parseFactoryYaml,
  verifyLockfile,
} from "./index.js";

const BASE_YAML = `
apiVersion: factory.oss/v1alpha1
kind: Factory
metadata:
  name: org-base
  labels:
    org: acme
    compliance: pci-dss
config:
  sandboxes:
    agent:
      driver: docker
      egress: deny-all
      image: oci://ghcr.io/acme/agent:v1
  workflow:
    budget:
      maxDuration: 10m
      maxCostUsd: 3.00
    steps:
      - id: code
        kind: work
        sandbox: agent
        worker: oci://ghcr.io/acme/worker:v1
        inputs: [task]
        outputs: [patch]
  triggers:
    - type: blueprint-updated
  publishers:
    - name: prod
      driver: argocd
      requireGates: [org-slsa-provenance]
`;

const OVERRIDE_YAML = `
apiVersion: factory.oss/v1alpha1
kind: Factory
metadata:
  name: payments-factory
  labels:
    team: payments
config:
  sandboxes:
    agent:
      driver: docker
      egress: deny-all
      image: oci://ghcr.io/acme/agent:v2
  workflow:
    budget:
      maxDuration: 30m
      maxCostUsd: 10.00
    steps:
      - id: code
        kind: work
        sandbox: agent
        worker: oci://ghcr.io/acme/worker:v2
        inputs: [task]
        outputs: [patch]
  triggers:
    - type: github-issue-labeled
  publishers:
    - name: prod
      driver: argocd
      requireGates: [team-smoke-test]
`;

test("mergeFactoryManifests preserves mandatory gates, appends triggers, and keeps stricter budgets", () => {
  const base = parseFactoryYaml(BASE_YAML);
  const override = parseFactoryYaml(OVERRIDE_YAML);
  const merged = mergeFactoryManifests(base, override);

  assert.equal(merged.metadata.name, "payments-factory");
  assert.equal(merged.metadata.labels.compliance, "pci-dss");
  assert.equal(merged.metadata.labels.team, "payments");

  // Budgets keep stricter (lower) base caps
  assert.equal(merged.config.workflow.budget?.maxDuration, "10m");
  assert.equal(merged.config.workflow.budget?.maxCostUsd, 3.0);

  // Triggers append
  assert.equal(merged.config.triggers.length, 2);

  // Publisher requireGates union so downstream cannot remove org-slsa-provenance
  const prod = merged.config.publishers.find((p) => p.name === "prod");
  assert.deepEqual(prod?.requireGates, ["org-slsa-provenance", "team-smoke-test"]);
});

test("generateLockfile & verifyLockfile detect local file drift", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "open-factory-lock-test-"));
  try {
    const workerFile = path.join(tmpDir, "worker.mjs");
    await writeFile(workerFile, "console.log('v1');\n", "utf8");

    const factory = parseFactoryYaml(`
apiVersion: factory.oss/v1alpha1
kind: Factory
metadata:
  name: lock-test
config:
  sandboxes:
    s1:
      driver: local
      egress: deny-all
      image: local:node
  workflow:
    steps:
      - id: build
        kind: work
        sandbox: s1
        worker: ./worker.mjs
        inputs: [task]
        outputs: [out]
`);

    const lock = await generateLockfile(factory, { baseDir: tmpDir });
    const okCheck = await verifyLockfile(factory, lock, { baseDir: tmpDir });
    assert.equal(okCheck.ok, true);

    // Mutate local worker -> lock verification must fail closed
    await writeFile(workerFile, "console.log('tampered');\n", "utf8");
    const driftCheck = await verifyLockfile(factory, lock, { baseDir: tmpDir });
    assert.equal(driftCheck.ok, false);
    assert.match(driftCheck.errors[0] ?? "", /Local content changed/);

    const ir = compileToCanonicalIR(factory, [], lock);
    assert.equal(ir.irVersion, "v1alpha1");
    assert.ok(ir.pinnedDigests["worker:build"]?.startsWith("sha256:"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
