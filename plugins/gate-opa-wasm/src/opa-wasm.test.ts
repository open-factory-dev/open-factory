import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { API_VERSION, type GateManifest, type LedgerSummaryView } from "@open-factory/spec";
import { interpretOpaResult, OpaWasmGateEvaluator } from "./index.js";

const SAMPLE_LEDGER: LedgerSummaryView = {
  runId: "run_opa_1",
  slsaBuildLevel: 3,
  verifiedSignerCount: 2,
  predicateTypes: [
    "https://slsa.dev/provenance/v1",
    "https://factory.oss/eval-summary/v1",
  ],
  summaries: {
    eval: { passed: true, passRate: 1.0, metrics: { testsPassed: 4 } },
    sbom: { criticalVulns: 0, highVulns: 0, mediumVulns: 0, lowVulns: 0 },
  },
  attestations: [],
};

test("interpretOpaResult handles boolean, structured allow/deny/escalate, and fail-closed empty sets", () => {
  assert.equal(interpretOpaResult("g1", [{ result: true }]).verdict, "ALLOW");
  assert.equal(interpretOpaResult("g1", [{ result: false }]).verdict, "DENY");
  assert.equal(interpretOpaResult("g1", []).verdict, "DENY");

  const escalated = interpretOpaResult("g1", [
    {
      result: {
        allow: false,
        escalate: true,
        violations: ["High-risk change requires security sign-off"],
      },
    },
  ]);
  assert.equal(escalated.verdict, "ESCALATE_HUMAN");
  assert.equal(escalated.violations.length, 1);

  const denied = interpretOpaResult("g1", [
    {
      result: {
        allow: false,
        violations: [{ ruleId: "cve-check", message: "Critical CVE found" }],
      },
    },
  ]);
  assert.equal(denied.verdict, "DENY");
  assert.equal(denied.violations[0]?.ruleId, "cve-check");
});

test("OpaWasmGateEvaluator loads wasmPath, caches policy, evaluates Ledger metadata, and fails closed if missing", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "open-factory-opa-test-"));
  try {
    const wasmFile = path.join(dir, "policy.wasm");
    await writeFile(wasmFile, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));

    let loadCalls = 0;
    const evaluator = new OpaWasmGateEvaluator(dir, async () => {
      loadCalls += 1;
      return {
        evaluate(input: unknown) {
          const ctx = input as { ledger: LedgerSummaryView };
          const ok =
            ctx.ledger.slsaBuildLevel >= 3 &&
            (ctx.ledger.summaries.eval?.passRate ?? 0) >= 0.99 &&
            (ctx.ledger.summaries.sbom?.criticalVulns ?? 1) === 0;
          return [{ result: ok }];
        },
      };
    });

    const gate: GateManifest = {
      apiVersion: API_VERSION,
      kind: "Gate",
      metadata: { name: "org-opa-gate", labels: {} },
      spec: {
        selector: { matchLabels: { compliance: "pci-dss" } },
        engine: "opa-wasm",
        requiredPredicates: [],
        wasmPath: "./policy.wasm",
        rules: [],
      },
    };

    // Pass case
    const passDecision = await evaluator.evaluate({
      gate,
      ledger: SAMPLE_LEDGER,
      factoryLabels: { compliance: "pci-dss" },
      publisherName: "github-pr",
    });
    assert.equal(passDecision.verdict, "ALLOW");

    // Fail case (uses cached compiled policy -> loadCalls stays 1)
    const failDecision = await evaluator.evaluate({
      gate,
      ledger: {
        ...SAMPLE_LEDGER,
        summaries: {
          ...SAMPLE_LEDGER.summaries,
          sbom: { criticalVulns: 2, highVulns: 0, mediumVulns: 0, lowVulns: 0 },
        },
      },
      factoryLabels: { compliance: "pci-dss" },
      publisherName: "github-pr",
    });
    assert.equal(failDecision.verdict, "DENY");
    assert.equal(loadCalls, 1, "Policy WASM should be cached by content hash");

    // Missing wasmPath -> fail-closed DENY
    const missingDecision = await evaluator.evaluate({
      gate: { ...gate, spec: { ...gate.spec, wasmPath: "./does-not-exist.wasm" } },
      ledger: SAMPLE_LEDGER,
      factoryLabels: {},
      publisherName: "github-pr",
    });
    assert.equal(missingDecision.verdict, "DENY");
    assert.equal(missingDecision.violations[0]?.ruleId, "opa.load-failed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
