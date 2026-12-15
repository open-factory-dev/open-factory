import { z } from "zod";
import { DigestSchema } from "./ir.js";

export const IN_TOTO_STATEMENT_TYPE = "https://in-toto.io/Statement/v1" as const;

export const PREDICATE_TYPES = {
  SLSA_PROVENANCE_V1: "https://slsa.dev/provenance/v1",
  AGENT_TRACE_V1: "https://factory.oss/agent-trace/v1",
  EVAL_SUMMARY_V1: "https://factory.oss/eval-summary/v1",
  VULN_SUMMARY_V1: "https://factory.oss/vuln-summary/v1",
  WORKER_CLAIM_V1: "https://factory.oss/worker-claim/v1",
} as const;

export type PredicateType = (typeof PREDICATE_TYPES)[keyof typeof PREDICATE_TYPES];

export const InTotoSubjectSchema = z.object({
  name: z.string().min(1),
  digest: z.object({
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
});
export type InTotoSubject = z.infer<typeof InTotoSubjectSchema>;

export const AgentTracePredicateSchema = z.object({
  runId: z.string().min(1),
  stepId: z.string().min(1),
  taskDigest: DigestSchema,
  blueprintDigest: DigestSchema.optional(),
  sandboxImageDigest: DigestSchema.optional(),
  worker: z.object({
    id: z.string().min(1),
    model: z.string().optional(),
    promptHash: DigestSchema.optional(),
    iteration: z.number().int().positive(),
    exitCode: z.number().int(),
  }),
  usage: z.object({
    durationMs: z.number().nonnegative(),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    costUsd: z.number().nonnegative().optional(),
    metering: z.enum(["worker-reported", "control-plane-proxy"]).default("worker-reported"),
  }),
});
export type AgentTracePredicate = z.infer<typeof AgentTracePredicateSchema>;

export const EvalSummaryPredicateSchema = z.object({
  runId: z.string().min(1),
  stepId: z.string().min(1),
  verifier: z.string().min(1),
  holdoutSuite: z.string().min(1),
  iteration: z.number().int().positive(),
  passed: z.boolean(),
  passRate: z.number().min(0).max(1),
  isolated: z.boolean().optional(),
  verificationModel: z
    .enum(["blackbox-isolated", "blackbox-local", "whitebox-isolated", "whitebox-local"])
    .optional(),
  metrics: z.record(z.number()).default({}),
});
export type EvalSummaryPredicate = z.infer<typeof EvalSummaryPredicateSchema>;

export const VulnSummaryPredicateSchema = z.object({
  runId: z.string().min(1),
  stepId: z.string().min(1),
  scanner: z.string().min(1),
  criticalVulns: z.number().int().nonnegative(),
  highVulns: z.number().int().nonnegative().default(0),
  mediumVulns: z.number().int().nonnegative().default(0),
  lowVulns: z.number().int().nonnegative().default(0),
});
export type VulnSummaryPredicate = z.infer<typeof VulnSummaryPredicateSchema>;

export const SlsaProvenancePredicateSchema = z.object({
  buildDefinition: z.object({
    buildType: z.string().min(1),
    externalParameters: z.record(z.unknown()),
    resolvedDependencies: z
      .array(
        z.object({
          uri: z.string(),
          digest: z.record(z.string()).optional(),
        }),
      )
      .default([]),
  }),
  runDetails: z.object({
    builder: z.object({
      id: z.string().min(1),
      slsaBuildLevel: z.number().int().min(0).max(3).default(0),
    }),
    metadata: z.object({
      invocationId: z.string().min(1),
      startedOn: z.string().datetime(),
      finishedOn: z.string().datetime(),
    }),
  }),
});
export type SlsaProvenancePredicate = z.infer<typeof SlsaProvenancePredicateSchema>;

export const InTotoStatementSchema = z.object({
  _type: z.literal(IN_TOTO_STATEMENT_TYPE),
  subject: z.array(InTotoSubjectSchema).min(1),
  predicateType: z.string().min(1),
  predicate: z.record(z.unknown()),
});
export type InTotoStatement = z.infer<typeof InTotoStatementSchema>;

export const SignedAttestationSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  stepId: z.string().min(1),
  statement: InTotoStatementSchema,
  algorithm: z.literal("ed25519"),
  keyId: z.string().min(1),
  signature: z.string().min(1),
  signedAt: z.string().datetime(),
});
export type SignedAttestation = z.infer<typeof SignedAttestationSchema>;

export interface LedgerSummaryView {
  runId: string;
  slsaBuildLevel: number;
  verifiedSignerCount: number;
  predicateTypes: string[];
  summaries: {
    eval?: {
      passed: boolean;
      passRate: number;
      isolated?: boolean;
      verificationModel?: "blackbox-isolated" | "blackbox-local" | "whitebox-isolated" | "whitebox-local";
      metrics: Record<string, number>;
    };
    sbom?: {
      criticalVulns: number;
      highVulns: number;
      mediumVulns: number;
      lowVulns: number;
    };
  };
  attestations: SignedAttestation[];
}
