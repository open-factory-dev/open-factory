import { createHash } from "node:crypto";
import type { LedgerSummaryView } from "@open-factory/spec";
import type { RunRecord, StepExecutionRecord, StoredGateDecision } from "./store.js";

export interface OtlpAttribute {
  key: string;
  value: { stringValue?: string; intValue?: string; doubleValue?: number; boolValue?: boolean };
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code: number; message?: string };
}

export interface OtlpExportTraceServiceRequest {
  resourceSpans: Array<{
    resource: { attributes: OtlpAttribute[] };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: OtlpSpan[];
    }>;
  }>;
}

function deterministicHex(seed: string, bytes: number): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, bytes * 2);
}

function isoToUnixNano(iso?: string): string {
  const ms = iso ? Date.parse(iso) : Date.now();
  const safeMs = Number.isNaN(ms) ? Date.now() : ms;
  return (BigInt(safeMs) * 1_000_000n).toString();
}

function attrStr(key: string, val: string): OtlpAttribute {
  return { key, value: { stringValue: val } };
}

function attrInt(key: string, val: number): OtlpAttribute {
  return { key, value: { intValue: String(Math.trunc(val)) } };
}

function attrNum(key: string, val: number): OtlpAttribute {
  return { key, value: { doubleValue: val } };
}

/**
 * Converts a completed or paused Open Factory run + step executions + gate verdicts
 * into a standard OpenTelemetry OTLP/HTTP JSON `ExportTraceServiceRequest`.
 */
export function buildOtlpTracePayload(params: {
  run: RunRecord;
  steps: StepExecutionRecord[];
  gates?: StoredGateDecision[];
  ledger?: LedgerSummaryView;
}): OtlpExportTraceServiceRequest {
  const { run, steps, gates = [], ledger } = params;
  const traceId = deterministicHex(`trace:${run.id}`, 16);
  const rootSpanId = deterministicHex(`span:${run.id}:root`, 8);

  const rootAttrs: OtlpAttribute[] = [
    attrStr("open_factory.run_id", run.id),
    attrStr("open_factory.factory_name", run.factoryName),
    attrStr("open_factory.status", run.status),
    attrStr("open_factory.task_id", run.task.id),
    attrStr("open_factory.task_type", run.task.type),
    attrNum("open_factory.total_cost_usd", run.totalCostUsd),
  ];
  if (ledger) {
    rootAttrs.push(attrInt("open_factory.slsa_build_level", ledger.slsaBuildLevel));
    rootAttrs.push(attrInt("open_factory.verified_attestations", ledger.verifiedSignerCount));
  }

  const spans: OtlpSpan[] = [
    {
      traceId,
      spanId: rootSpanId,
      name: `factory.run ${run.factoryName}`,
      kind: 1, // SPAN_KIND_INTERNAL
      startTimeUnixNano: isoToUnixNano(run.startedAt),
      endTimeUnixNano: isoToUnixNano(run.finishedAt ?? new Date().toISOString()),
      attributes: rootAttrs,
      status: {
        code: run.status === "FAILED" || run.status === "GATE_DENIED" || run.status === "BUDGET_EXCEEDED" ? 2 : 1,
        ...(run.errorMessage ? { message: run.errorMessage } : {}),
      },
    },
  ];

  for (const step of steps) {
    const stepAttrs: OtlpAttribute[] = [
      attrStr("open_factory.step_id", step.stepId),
      attrStr("open_factory.step_kind", step.stepKind),
      attrInt("open_factory.iteration", step.iteration),
      attrStr("open_factory.status", step.status),
    ];
    if (step.trace?.model) stepAttrs.push(attrStr("gen_ai.request.model", step.trace.model));
    if (step.usage?.inputTokens !== undefined) {
      stepAttrs.push(attrInt("gen_ai.usage.input_tokens", step.usage.inputTokens));
    }
    if (step.usage?.outputTokens !== undefined) {
      stepAttrs.push(attrInt("gen_ai.usage.output_tokens", step.usage.outputTokens));
    }
    if (step.usage?.costUsd !== undefined) {
      stepAttrs.push(attrNum("open_factory.cost_usd", step.usage.costUsd));
    }

    spans.push({
      traceId,
      spanId: deterministicHex(`span:${run.id}:${step.id}`, 8),
      parentSpanId: rootSpanId,
      name: `factory.step ${step.stepKind}:${step.stepId}`,
      kind: 1,
      startTimeUnixNano: isoToUnixNano(step.startedAt),
      endTimeUnixNano: isoToUnixNano(step.finishedAt ?? step.startedAt),
      attributes: stepAttrs,
      status: {
        code: step.status === "FAILED" ? 2 : 1,
        ...(step.errorMessage ? { message: step.errorMessage } : {}),
      },
    });
  }

  for (const g of gates) {
    spans.push({
      traceId,
      spanId: deterministicHex(`span:${run.id}:gate:${g.id}`, 8),
      parentSpanId: rootSpanId,
      name: `factory.gate ${g.gateName}`,
      kind: 1,
      startTimeUnixNano: isoToUnixNano(g.evaluatedAt),
      endTimeUnixNano: isoToUnixNano(g.evaluatedAt),
      attributes: [
        attrStr("open_factory.gate_name", g.gateName),
        attrStr("open_factory.publisher_name", g.publisherName),
        attrStr("open_factory.gate_verdict", g.decision.verdict),
        attrInt("open_factory.violation_count", g.decision.violations.length),
      ],
      status: {
        code: g.decision.verdict === "ALLOW" ? 1 : 2,
        ...(g.decision.violations[0]?.message ? { message: g.decision.violations[0].message } : {}),
      },
    });
  }

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            attrStr("service.name", "open-factory"),
            attrStr("service.version", "1.0.0"),
            attrStr("open_factory.factory", run.factoryName),
          ],
        },
        scopeSpans: [
          {
            scope: { name: "@open-factory/core", version: "1.0.0" },
            spans,
          },
        ],
      },
    ],
  };
}

/**
 * Exports an OTLP trace payload to an OTLP/HTTP JSON receiver (e.g., Grafana Tempo,
 * Jaeger, Datadog OTLP, Honeycomb, OpenTelemetry Collector).
 */
export async function exportOtlpTraceHttp(params: {
  endpoint: string;
  payload: OtlpExportTraceServiceRequest;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; status: number }> {
  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const normalizedUrl = params.endpoint.endsWith("/v1/traces")
    ? params.endpoint
    : `${params.endpoint.replace(/\/+$/, "")}/v1/traces`;

  const res = await fetchFn(normalizedUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...params.headers,
    },
    body: JSON.stringify(params.payload),
  });
  return { ok: res.ok, status: res.status };
}
