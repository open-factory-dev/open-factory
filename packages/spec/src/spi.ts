import type { ArtifactRef, GateManifest, SandboxConfig, Task } from "./ir.js";
import type { LedgerSummaryView } from "./predicates.js";

export const SPI_VERSION = "v1alpha1" as const;

export type SpiErrorKind = "INFRA_TRANSIENT" | "DOMAIN_FAILURE" | "FATAL_CONTRACT";

export class SpiError extends Error {
  readonly kind: SpiErrorKind;
  readonly code: string;
  override readonly cause?: unknown;

  constructor(kind: SpiErrorKind, code: string, message: string, cause?: unknown) {
    super(message);
    this.name = "SpiError";
    this.kind = kind;
    this.code = code;
    this.cause = cause;
  }
}

export interface PluginHandshake {
  spiVersion: typeof SPI_VERSION;
  name: string;
  capabilities: string[];
}

export interface ExecutionTrace {
  workerId: string;
  model?: string;
  promptHash?: string;
  toolCalls?: number;
  exitCode: number;
  stdoutTail?: string;
  stderrTail?: string;
}

export interface UsageMetrics {
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  metering: "worker-reported" | "control-plane-proxy";
}

export type WorkerOutcome = "COMPLETED" | "RETRYABLE_FAIL" | "FATAL_FAIL" | "AWAITING_HUMAN";

export interface WorkerResult {
  outcome: WorkerOutcome;
  outputs: ArtifactRef[];
  trace: ExecutionTrace;
  usage: UsageMetrics;
  resumeToken?: string;
  summary?: Record<string, unknown>;
}

// 1. Sandbox SPI
export interface SandboxHandle {
  id: string;
  driver: string;
  image: string;
  imageDigest?: string;
  workDir: string;
}

export interface CreateSandboxRequest {
  runId: string;
  stepId: string;
  iteration: number;
  config: SandboxConfig;
  signal?: AbortSignal;
}

export interface SandboxExecRequest {
  handle: SandboxHandle;
  workerRef: string;
  command?: string[];
  inputDir: string;
  outputDir: string;
  env?: Record<string, string>;
  /** Optional host Unix Domain Socket path for the Control-Plane LLM Proxy (mounted into --network=none containers). */
  proxySocketPath?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onLog?: (stream: "stdout" | "stderr", line: string) => void;
}

export interface SandboxIsolationProof {
  runtime: "docker" | "firecracker" | "local";
  networkNone: boolean;
  readOnlyRootfs: boolean;
  nonRootUser: boolean;
  capsDropped: boolean;
  /** True only when isolation parameters were verified at runtime (e.g., via container inspection or enforced kernel/container flags). */
  verifiedAtRuntime: boolean;
}

export interface SandboxExecResult {
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  traceFilePath?: string;
  isolation?: SandboxIsolationProof;
}

export interface SandboxDriver {
  readonly handshake: PluginHandshake;
  create(req: CreateSandboxRequest): Promise<SandboxHandle>;
  exec(req: SandboxExecRequest): Promise<SandboxExecResult>;
  snapshot?(handle: SandboxHandle): Promise<ArtifactRef>;
  destroy(handle: SandboxHandle): Promise<void>;
}

// 2. External / Async Worker SPI
export interface WorkerExecuteRequest {
  runId: string;
  stepId: string;
  workerRef: string;
  prompt?: string;
  inputs: Record<string, ArtifactRef>;
  context: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface WorkerDriver {
  readonly handshake: PluginHandshake;
  execute(req: WorkerExecuteRequest): Promise<WorkerResult>;
}

// 3. Verifier SPI
export interface VerifierHandle {
  id: string;
  driver: string;
  workDir: string;
}

export interface ProvisionVerifierRequest {
  runId: string;
  stepId: string;
  iteration: number;
  verifierName: string;
  holdoutSuite: string;
  signal?: AbortSignal;
}

export interface VerifyRequest {
  handle: VerifierHandle;
  holdoutSuite: string;
  candidateArtifacts: Record<string, ArtifactRef>;
  artifactPaths: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Docker image to run holdout verification inside (enforces --network=none, --read-only, non-root). */
  sandboxImage?: string;
  /** Must be explicitly true to allow running holdout verification directly on the host. */
  allowHostExecution?: boolean;
}

export type VerificationModel =
  | "blackbox-isolated"
  | "blackbox-local"
  | "whitebox-isolated"
  | "whitebox-local";

export interface EvalResult {
  passed: boolean;
  passRate: number;
  metrics: Record<string, number>;
  reportOutputs?: Array<{ name: string; content: Buffer; mediaType: string }>;
  sanitizedFeedback: string;
  /** True only when candidate code was graded inside an isolated container/VM sandbox (never host). */
  isolated?: boolean;
  /** Distinguishes black-box grading (grader never imports candidate code) from in-process white-box test runs. */
  verificationModel?: VerificationModel;
}

export interface VerifierDriver {
  readonly handshake: PluginHandshake;
  provision(req: ProvisionVerifierRequest): Promise<VerifierHandle>;
  verify(req: VerifyRequest): Promise<EvalResult>;
  teardown(handle: VerifierHandle): Promise<void>;
}

// 4. Gate SPI
export type GateVerdict = "ALLOW" | "DENY" | "ESCALATE_HUMAN";

export interface PolicyViolation {
  gate: string;
  ruleId: string;
  message: string;
}

export interface GateDecision {
  verdict: GateVerdict;
  violations: PolicyViolation[];
}

export interface EvaluateGateRequest {
  gate: GateManifest;
  ledger: LedgerSummaryView;
  factoryLabels: Record<string, string>;
  publisherName: string;
}

export interface GateEvaluator {
  readonly handshake: PluginHandshake;
  evaluate(req: EvaluateGateRequest): Promise<GateDecision>;
}

// 5. Trigger SPI (v1.0)
export interface CloudEventEnvelope {
  id: string;
  source: string;
  type: string;
  time: string;
  data: Record<string, unknown>;
}

export interface TriggerAdapter {
  readonly handshake: PluginHandshake;
  normalize(event: CloudEventEnvelope): Promise<Task>;
}

// 6. Publisher & Catalog SPI
export interface PublishRequest {
  runId: string;
  factoryName: string;
  publisherName: string;
  task: Task;
  artifacts: Record<string, ArtifactRef>;
  ledger: LedgerSummaryView;
  options?: Record<string, unknown>;
}

export interface PublishResult {
  publishId: string;
  url?: string;
  summary: string;
  metadata?: Record<string, unknown>;
}

export interface PublisherDriver {
  readonly handshake: PluginHandshake;
  publish(req: PublishRequest): Promise<PublishResult>;
  rollback?(publishId: string): Promise<void>;
}

export interface AssetRecord {
  assetId: string;
  publisher: string;
  artifactDigest: string;
  blueprintDigest?: string;
  owner: string;
  updatedAt: string;
}

export interface CatalogSink {
  readonly handshake: PluginHandshake;
  upsertAsset(record: AssetRecord): Promise<void>;
}

// 7. HumanChannel SPI (v0.6 — channel-agnostic bidirectional approval bridge)
export type HumanDecision = "approve" | "revise" | "reject";

export interface HumanArtifactPreview {
  name: string;
  digest: string;
  localPath?: string;
  preview?: string;
}

export interface HumanApprovalPrompt {
  runId: string;
  stepId: string;
  resumeToken: string;
  prompt?: string;
  canRevise: boolean;
  loopTo?: string;
  artifacts: HumanArtifactPreview[];
}

export interface HumanApprovalResponse {
  runId: string;
  resumeToken: string;
  decision: HumanDecision;
  text?: string;
  actor?: string;
}

export interface HumanChannel {
  readonly handshake: PluginHandshake;
  present(req: HumanApprovalPrompt, signal?: AbortSignal): Promise<{ externalId?: string } | void>;
  listen?(
    onResponse: (resp: HumanApprovalResponse) => Promise<void> | void,
  ): Promise<() => Promise<void> | void>;
}
