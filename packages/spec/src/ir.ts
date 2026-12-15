import { z } from "zod";

export const API_VERSION = "factory.oss/v1alpha1" as const;

export const DigestSchema = z
  .string()
  .regex(/^sha256:[a-f0-9]{64}$/, "Expected sha256:<64-hex> digest");
export type Digest = z.infer<typeof DigestSchema>;

export const DurationSchema = z
  .string()
  .regex(/^\d+(ms|s|m|h)$/, "Expected duration like 500ms, 30s, 15m, or 2h");
export type Duration = z.infer<typeof DurationSchema>;

export function parseDurationMs(duration: string): number {
  const match = /^(\d+)(ms|s|m|h)$/.exec(duration);
  if (!match) {
    throw new Error(`Invalid duration format: "${duration}"`);
  }
  const value = Number(match[1]);
  const unit = match[2];
  switch (unit) {
    case "ms":
      return value;
    case "s":
      return value * 1000;
    case "m":
      return value * 60 * 1000;
    case "h":
      return value * 60 * 60 * 1000;
    default:
      throw new Error(`Unsupported duration unit: "${unit}"`);
  }
}

export const ArtifactRefSchema = z.object({
  name: z.string().min(1),
  digest: DigestSchema,
  mediaType: z.string().min(1).default("application/octet-stream"),
  casUri: z.string().min(1),
  sizeBytes: z.number().int().nonnegative().optional(),
});
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

export const SandboxConfigSchema = z.object({
  driver: z.string().min(1).default("docker"),
  image: z.string().min(1),
  egress: z.enum(["deny-all", "allowlist"]).default("deny-all"),
  egressAllowlist: z.array(z.string()).optional(),
  env: z.record(z.string()).optional(),
  workdir: z.string().optional(),
  cpuLimit: z.number().positive().optional(),
  memoryMb: z.number().int().positive().optional(),
});
export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

export const BudgetConfigSchema = z.object({
  maxDuration: DurationSchema.optional(),
  maxCostUsd: z.number().positive().optional(),
  maxIterations: z.number().int().positive().optional(),
  enforceProxyMetering: z.boolean().optional(),
});
export type BudgetConfig = z.infer<typeof BudgetConfigSchema>;

export const HookActionSchema = z
  .object({
    name: z.string().min(1),
    matchSteps: z.array(z.string()).optional(),
    run: z.array(z.string().min(1)).min(1).optional(),
    webhook: z.string().url().optional(),
    headers: z.record(z.string()).optional(),
    timeout: DurationSchema.optional(),
    continueOnError: z.boolean().default(false),
  })
  .refine((h) => Boolean(h.run || h.webhook), {
    message: "Hook must specify either 'run' command or 'webhook' URL",
  });
export type HookAction = z.infer<typeof HookActionSchema>;

export const HooksConfigSchema = z.object({
  beforeRun: z.array(HookActionSchema).default([]),
  afterRun: z.array(HookActionSchema).default([]),
  beforeStep: z.array(HookActionSchema).default([]),
  afterStep: z.array(HookActionSchema).default([]),
  onRetry: z.array(HookActionSchema).default([]),
  onAwaitingHuman: z.array(HookActionSchema).default([]),
  onGateDeny: z.array(HookActionSchema).default([]),
  onFailure: z.array(HookActionSchema).default([]),
});
export type HooksConfig = z.infer<typeof HooksConfigSchema>;

export const PluginKindSchema = z.enum([
  "sandbox",
  "worker",
  "verifier",
  "gate",
  "publisher",
  "channel",
]);
export type PluginKind = z.infer<typeof PluginKindSchema>;

/**
 * Declarative `plugin.yaml` manifest for installable OCI or local plugins (v0.7).
 */
export const PluginManifestSchema = z.object({
  apiVersion: z.literal(API_VERSION).default(API_VERSION),
  kind: z.literal("Plugin").default("Plugin"),
  metadata: z.object({
    name: z.string().min(1),
    version: z.string().default("0.1.0"),
    description: z.string().optional(),
  }),
  spec: z.object({
    kind: PluginKindSchema,
    spiVersion: z.string().default("v1alpha1"),
    transport: z.enum(["stdio-jsonrpc"]).default("stdio-jsonrpc"),
    entrypoint: z.array(z.string().min(1)).min(1),
    requiredEnv: z.array(z.string().min(1)).default([]),
    optionalEnv: z.array(z.string().min(1)).default([]),
    configSchema: z.record(z.unknown()).optional(),
  }),
});
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export const ExternalPluginConfigSchema = z
  .object({
    kind: PluginKindSchema,
    name: z.string().min(1),
    transport: z.enum(["stdio-jsonrpc"]).default("stdio-jsonrpc"),
    command: z.array(z.string().min(1)).min(1).optional(),
    uses: z.string().min(1).optional(),
    env: z.record(z.string()).optional(),
  })
  .refine((p) => Boolean((p.command && p.command.length > 0) || p.uses), {
    message: "Plugin must specify either 'command' or 'uses' (oci://... or local plugin directory)",
  });
export type ExternalPluginConfig = z.infer<typeof ExternalPluginConfigSchema>;

export const FailureLoopSchema = z.object({
  loopTo: z.string().min(1),
  maxIterations: z.number().int().positive(),
});
export type FailureLoop = z.infer<typeof FailureLoopSchema>;

export const WorkStepSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("work"),
  sandbox: z.string().min(1),
  worker: z.string().min(1),
  prompt: z.string().optional(),
  readOnly: z.boolean().optional(),
  command: z.array(z.string()).optional(),
  inputs: z.array(z.string()).default([]),
  outputs: z.array(z.string()).default([]),
  timeout: DurationSchema.optional(),
});
export type WorkStep = z.infer<typeof WorkStepSchema>;

export const VerifyStepSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("verify"),
  verifier: z.string().min(1),
  holdoutSuite: z.string().min(1),
  inputs: z.array(z.string()).default([]),
  outputs: z.array(z.string()).default([]),
  onFailure: FailureLoopSchema.optional(),
  timeout: DurationSchema.optional(),
});
export type VerifyStep = z.infer<typeof VerifyStepSchema>;

export const ApproveStepSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("approve"),
  worker: z.string().min(1),
  inputs: z.array(z.string()).default([]),
  prompt: z.string().optional(),
  onReject: FailureLoopSchema.optional(),
  timeout: DurationSchema.optional(),
});
export type ApproveStep = z.infer<typeof ApproveStepSchema>;

export const FactoryStepSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("factory"),
  uses: z.string().min(1),
  inputs: z.array(z.string()).default([]),
  outputs: z.array(z.string()).default([]),
  timeout: DurationSchema.optional(),
});
export type FactoryStep = z.infer<typeof FactoryStepSchema>;

export const WorkflowStepSchema = z.discriminatedUnion("kind", [
  WorkStepSchema,
  VerifyStepSchema,
  ApproveStepSchema,
  FactoryStepSchema,
]);
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export const WorkflowConfigSchema = z.object({
  budget: BudgetConfigSchema.optional(),
  steps: z.array(WorkflowStepSchema).default([]),
});
export type WorkflowConfig = z.infer<typeof WorkflowConfigSchema>;

export const TriggerConfigSchema = z.object({
  type: z.string().min(1),
  match: z.record(z.unknown()).optional(),
  mode: z.string().optional(),
});
export type TriggerConfig = z.infer<typeof TriggerConfigSchema>;

export const PublisherConfigSchema = z.object({
  name: z.string().min(1),
  driver: z.string().min(1),
  strategy: z.string().optional(),
  requireGates: z.array(z.string()).default([]),
  options: z.record(z.unknown()).optional(),
});
export type PublisherConfig = z.infer<typeof PublisherConfigSchema>;

export const MetadataSchema = z.object({
  name: z.string().min(1),
  labels: z.record(z.string()).default({}),
});
export type Metadata = z.infer<typeof MetadataSchema>;

export const FactoryManifestSchema = z.object({
  apiVersion: z.literal(API_VERSION),
  kind: z.literal("Factory"),
  metadata: MetadataSchema,
  config: z.object({
    extends: z.string().optional(),
    blueprint: z.string().optional(),
    taskSchema: z.string().optional(),
    plugins: z.array(ExternalPluginConfigSchema).optional(),
    hooks: HooksConfigSchema.optional(),
    sandboxes: z.record(SandboxConfigSchema).default({}),
    workflow: WorkflowConfigSchema.default({ steps: [] }),
    triggers: z.array(TriggerConfigSchema).default([]),
    publishers: z.array(PublisherConfigSchema).default([]),
  }),
});
export type FactoryManifest = z.infer<typeof FactoryManifestSchema>;

export const GateSelectorSchema = z.object({
  matchLabels: z.record(z.string()).optional(),
  matchPublisher: z.string().optional(),
  /** Bind gate to an org-controlled repository identifier (e.g. "org/repo") rather than repo-editable labels. */
  matchRepo: z.string().optional(),
});
export type GateSelector = z.infer<typeof GateSelectorSchema>;

export const GateRuleSchema = z.object({
  id: z.string().min(1),
  field: z.string().min(1),
  op: z.enum(["==", "!=", ">=", ">", "<=", "<"]),
  value: z.union([z.number(), z.string(), z.boolean()]),
  message: z.string().min(1),
  onFail: z.enum(["DENY", "ESCALATE_HUMAN"]).default("DENY"),
});
export type GateRule = z.infer<typeof GateRuleSchema>;

export const GateManifestSchema = z.object({
  apiVersion: z.literal(API_VERSION),
  kind: z.literal("Gate"),
  metadata: MetadataSchema,
  spec: z.object({
    selector: GateSelectorSchema.default({}),
    engine: z.string().min(1).default("builtin"),
    requiredPredicates: z.array(z.string()).default([]),
    policy: z.string().optional(),
    wasmPath: z.string().optional(),
    rules: z.array(GateRuleSchema).default([]),
  }),
});
export type GateManifest = z.infer<typeof GateManifestSchema>;

export const TaskSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1).default("generic"),
  title: z.string().min(1),
  description: z.string().optional(),
  payload: z.record(z.unknown()).default({}),
  idempotencyKey: z.string().optional(),
  createdAt: z.string().datetime().optional(),
});
export type Task = z.infer<typeof TaskSchema>;

export const FactoryLockEntrySchema = z.object({
  ref: z.string().min(1),
  digest: DigestSchema,
  mediaType: z.string().optional(),
  resolvedAt: z.string().datetime(),
});
export type FactoryLockEntry = z.infer<typeof FactoryLockEntrySchema>;

export const FactoryLockSchema = z.object({
  version: z.literal(1),
  factoryName: z.string().min(1),
  entries: z.record(FactoryLockEntrySchema),
});
export type FactoryLock = z.infer<typeof FactoryLockSchema>;

export const CanonicalIRSchema = z.object({
  irVersion: z.literal("v1alpha1"),
  factory: FactoryManifestSchema,
  gates: z.array(GateManifestSchema).default([]),
  pinnedDigests: z.record(DigestSchema).default({}),
});
export type CanonicalIR = z.infer<typeof CanonicalIRSchema>;
