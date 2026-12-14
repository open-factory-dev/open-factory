import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildOtlpTracePayload, exportOtlpTraceHttp } from "./otel.js";

describe("v1.0 OpenTelemetry OTLP/HTTP trace export", () => {
  it("builds valid OTLP spans with W3C trace/span IDs and exports over HTTP /v1/traces", async () => {
    const payload = buildOtlpTracePayload({
      run: {
        id: "run_otel_1",
        factoryName: "spec-to-pr",
        status: "SUCCEEDED",
        totalCostUsd: 0.042,
        startedAt: "2026-12-14T10:00:00.000Z",
        finishedAt: "2026-12-14T10:00:12.000Z",
        task: {
          id: "t1",
          type: "ad-hoc",
          title: "Add SSO",
          description: "",
          payload: {},
          createdAt: "2026-12-14T10:00:00.000Z",
        },
        ir: {} as never,
      },
      steps: [
        {
          id: "run_otel_1:spec:1",
          runId: "run_otel_1",
          stepId: "spec",
          stepKind: "work",
          iteration: 1,
          status: "SUCCEEDED",
          inputs: {},
          outputs: {},
          trace: { workerId: "coding-agent:claude:spec", model: "claude-sonnet-4-6", exitCode: 0 },
          usage: {
            durationMs: 4200,
            inputTokens: 1200,
            outputTokens: 350,
            costUsd: 0.042,
            metering: "worker-reported",
          },
          startedAt: "2026-12-14T10:00:01.000Z",
          finishedAt: "2026-12-14T10:00:05.200Z",
        },
      ],
      gates: [
        {
          id: "g1",
          runId: "run_otel_1",
          publisherName: "github-pr",
          gateName: "release-gate",
          decision: { verdict: "ALLOW", violations: [] },
          evaluatedAt: "2026-12-14T10:00:11.000Z",
        },
      ],
      ledger: {
        runId: "run_otel_1",
        slsaBuildLevel: 3,
        verifiedSignerCount: 2,
        predicateTypes: [],
        attestations: [],
        summaries: {},
      },
    });

    const spans = payload.resourceSpans[0]!.scopeSpans[0]!.spans;
    assert.equal(spans.length, 3); // root + spec step + release-gate
    assert.match(spans[0]!.traceId, /^[0-9a-f]{32}$/);
    assert.match(spans[0]!.spanId, /^[0-9a-f]{16}$/);
    assert.equal(spans[1]!.parentSpanId, spans[0]!.spanId);
    assert.equal(spans[2]!.name, "factory.gate release-gate");

    let postedUrl = "";
    const res = await exportOtlpTraceHttp({
      endpoint: "http://127.0.0.1:4318",
      payload,
      fetchImpl: (async (url: string | URL | Request) => {
        postedUrl = String(url);
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(res.ok, true);
    assert.equal(postedUrl, "http://127.0.0.1:4318/v1/traces");
  });
});
