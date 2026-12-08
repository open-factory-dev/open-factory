import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildCosignVerifyArgs,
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

test("v0.5 mergeFactoryManifests appends org hooks, merges plugins, and ORs enforceProxyMetering", () => {
  const base = parseFactoryYaml(`
apiVersion: factory.oss/v1alpha1
kind: Factory
metadata:
  name: org-hardened
config:
  plugins:
    - kind: publisher
      name: jira-sync
      command: ["./org-jira-plugin"]
  hooks:
    beforeRun:
      - name: org-audit-start
        webhook: https://audit.org.example/start
    onGateDeny:
      - name: org-sec-alert
        webhook: https://sec.org.example/deny
  sandboxes:
    s1:
      driver: docker
      egress: deny-all
      image: oci://ghcr.io/acme/agent:v1
  workflow:
    budget:
      maxCostUsd: 5.00
      enforceProxyMetering: true
    steps:
      - id: work
        kind: work
        sandbox: s1
        worker: oci://ghcr.io/acme/w:v1
        inputs: [task]
        outputs: [patch]
`);

  const child = parseFactoryYaml(`
apiVersion: factory.oss/v1alpha1
kind: Factory
metadata:
  name: team-service
config:
  plugins:
    - kind: publisher
      name: jira-sync
      command: ["./team-jira-plugin"]
    - kind: gate
      name: custom-rego
      command: ["./custom-gate"]
  hooks:
    beforeRun:
      - name: team-slack-ping
        run: ["echo", "starting"]
  sandboxes:
    s1:
      driver: docker
      egress: deny-all
      image: oci://ghcr.io/acme/agent:v1
  workflow:
    budget:
      maxCostUsd: 20.00
      enforceProxyMetering: false
    steps:
      - id: work
        kind: work
        sandbox: s1
        worker: oci://ghcr.io/acme/w:v1
        inputs: [task]
        outputs: [patch]
`);

  const merged = mergeFactoryManifests(base, child);
  // Org enforceProxyMetering cannot be disabled by downstream child
  assert.equal(merged.config.workflow.budget?.enforceProxyMetering, true);
  assert.equal(merged.config.workflow.budget?.maxCostUsd, 5.0);

  // Hooks append additively so org hooks are always preserved
  assert.deepEqual(
    merged.config.hooks?.beforeRun.map((h) => h.name),
    ["org-audit-start", "team-slack-ping"],
  );
  assert.deepEqual(
    merged.config.hooks?.onGateDeny.map((h) => h.name),
    ["org-sec-alert"],
  );

  // Plugins override by kind:name while preserving new plugins
  const plugins = merged.config.plugins ?? [];
  assert.equal(plugins.length, 2);
  const jira = plugins.find((p) => p.kind === "publisher" && p.name === "jira-sync");
  assert.deepEqual(jira?.command, ["./team-jira-plugin"]);
  assert.ok(plugins.some((p) => p.kind === "gate" && p.name === "custom-rego"));
});

test("v0.5 buildCosignVerifyArgs supports keyed and keyless OIDC verification", () => {
  const keyed = buildCosignVerifyArgs("oci://ghcr.io/org/pack:v1", { publicKeyPath: "./cosign.pub" });
  assert.deepEqual(keyed, ["verify", "--key", "./cosign.pub", "ghcr.io/org/pack:v1"]);

  const keyless = buildCosignVerifyArgs("oci://ghcr.io/org/pack:v1", {
    certificateIdentityRegexp: "https://github.com/open-factory-dev/.*",
    certificateOidcIssuer: "https://token.actions.githubusercontent.com",
  });
  assert.deepEqual(keyless, [
    "verify",
    "--certificate-identity-regexp",
    "https://github.com/open-factory-dev/.*",
    "--certificate-oidc-issuer",
    "https://token.actions.githubusercontent.com",
    "ghcr.io/org/pack:v1",
  ]);
});
