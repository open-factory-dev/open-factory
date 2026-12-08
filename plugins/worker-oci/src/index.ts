import { z } from "zod";
import { DigestSchema } from "@open-factory/spec";

export const OCI_CONTRACT_PATHS = {
  INPUT_DIR: "/factory/in",
  OUTPUT_DIR: "/factory/out",
  TRACE_FILE: "/factory/out/trace.json",
  VULN_SUMMARY_FILE: "/factory/out/vuln-summary.json",
} as const;

export const OciWorkerTraceSchema = z.object({
  workerId: z.string().optional(),
  model: z.string().optional(),
  promptHash: DigestSchema.optional(),
  toolCalls: z.number().int().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  exitCode: z.number().int().optional(),
});
export type OciWorkerTrace = z.infer<typeof OciWorkerTraceSchema>;

export function parseOciWorkerTrace(jsonText: string): OciWorkerTrace {
  return OciWorkerTraceSchema.parse(JSON.parse(jsonText));
}

export function normalizeOciImageRef(ref: string): string {
  return ref.startsWith("oci://") ? ref.slice("oci://".length) : ref;
}
