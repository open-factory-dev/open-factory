import {
  API_VERSION,
  FactoryManifestSchema,
  GateManifestSchema,
  type ApproveStep,
  type BudgetConfig,
  type FactoryManifest,
  type FactoryStep,
  type GateManifest,
  type GateRule,
  type PublisherConfig,
  type SandboxConfig,
  type TriggerConfig,
  type VerifyStep,
  type WorkflowStep,
  type WorkStep,
} from "@open-factory/spec";

export interface DefineFactoryInput {
  name: string;
  labels?: Record<string, string>;
  extends?: string;
  blueprint?: string;
  taskSchema?: string;
  sandboxes: Record<string, SandboxConfig>;
  budget?: BudgetConfig;
  steps: WorkflowStep[];
  triggers?: TriggerConfig[];
  publishers?: PublisherConfig[];
}

export function defineFactory(input: DefineFactoryInput): FactoryManifest {
  return FactoryManifestSchema.parse({
    apiVersion: API_VERSION,
    kind: "Factory",
    metadata: {
      name: input.name,
      labels: input.labels ?? {},
    },
    config: {
      extends: input.extends,
      blueprint: input.blueprint,
      taskSchema: input.taskSchema,
      sandboxes: input.sandboxes,
      workflow: {
        budget: input.budget,
        steps: input.steps,
      },
      triggers: input.triggers ?? [],
      publishers: input.publishers ?? [],
    },
  });
}

export interface DefineGateInput {
  name: string;
  labels?: Record<string, string>;
  matchLabels?: Record<string, string>;
  matchPublisher?: string;
  engine?: string;
  requiredPredicates?: string[];
  policy?: string;
  rules?: GateRule[];
}

export function defineGate(input: DefineGateInput): GateManifest {
  return GateManifestSchema.parse({
    apiVersion: API_VERSION,
    kind: "Gate",
    metadata: {
      name: input.name,
      labels: input.labels ?? {},
    },
    spec: {
      selector: {
        matchLabels: input.matchLabels,
        matchPublisher: input.matchPublisher,
      },
      engine: input.engine ?? "builtin",
      requiredPredicates: input.requiredPredicates ?? [],
      policy: input.policy,
      rules: input.rules ?? [],
    },
  });
}

export function workStep(step: Omit<WorkStep, "kind">): WorkStep {
  return { ...step, kind: "work" };
}

export function verifyStep(step: Omit<VerifyStep, "kind">): VerifyStep {
  return { ...step, kind: "verify" };
}

export function approveStep(step: Omit<ApproveStep, "kind">): ApproveStep {
  return { ...step, kind: "approve" };
}

export function factoryStep(step: Omit<FactoryStep, "kind">): FactoryStep {
  return { ...step, kind: "factory" };
}
