import {
  parseDurationMs,
  type BudgetConfig,
  type ExternalPluginConfig,
  type FactoryManifest,
  type GateManifest,
  type HooksConfig,
  type PublisherConfig,
} from "@open-factory/spec";

function mergeBudgets(base?: BudgetConfig, override?: BudgetConfig): BudgetConfig | undefined {
  if (!base && !override) return undefined;
  if (!base) return override;
  if (!override) return base;

  // Enforce the stricter (lower) bound when both base pack and override specify limits
  let maxDuration = override.maxDuration ?? base.maxDuration;
  if (base.maxDuration && override.maxDuration) {
    maxDuration =
      parseDurationMs(base.maxDuration) <= parseDurationMs(override.maxDuration)
        ? base.maxDuration
        : override.maxDuration;
  }

  let maxCostUsd = override.maxCostUsd ?? base.maxCostUsd;
  if (base.maxCostUsd !== undefined && override.maxCostUsd !== undefined) {
    maxCostUsd = Math.min(base.maxCostUsd, override.maxCostUsd);
  }

  let maxIterations = override.maxIterations ?? base.maxIterations;
  if (base.maxIterations !== undefined && override.maxIterations !== undefined) {
    maxIterations = Math.min(base.maxIterations, override.maxIterations);
  }

  return {
    maxDuration,
    maxCostUsd,
    maxIterations,
    enforceProxyMetering: Boolean(base.enforceProxyMetering || override.enforceProxyMetering),
  };
}

function mergeHooks(base?: HooksConfig, override?: HooksConfig): HooksConfig | undefined {
  if (!base && !override) return undefined;
  const empty: HooksConfig = {
    beforeRun: [],
    afterRun: [],
    beforeStep: [],
    afterStep: [],
    onRetry: [],
    onAwaitingHuman: [],
    onGateDeny: [],
    onFailure: [],
  };
  const b = base ?? empty;
  const o = override ?? empty;
  // Additive merge: inherited org observability/audit hooks are always retained
  return {
    beforeRun: [...b.beforeRun, ...o.beforeRun],
    afterRun: [...b.afterRun, ...o.afterRun],
    beforeStep: [...b.beforeStep, ...o.beforeStep],
    afterStep: [...b.afterStep, ...o.afterStep],
    onRetry: [...b.onRetry, ...o.onRetry],
    onAwaitingHuman: [...b.onAwaitingHuman, ...o.onAwaitingHuman],
    onGateDeny: [...b.onGateDeny, ...o.onGateDeny],
    onFailure: [...b.onFailure, ...o.onFailure],
  };
}

function mergePlugins(
  base: ExternalPluginConfig[],
  override: ExternalPluginConfig[],
): ExternalPluginConfig[] {
  const byKey = new Map<string, ExternalPluginConfig>();
  for (const p of base) byKey.set(`${p.kind}:${p.name}`, p);
  for (const p of override) byKey.set(`${p.kind}:${p.name}`, p);
  return Array.from(byKey.values());
}

function mergePublishers(
  base: PublisherConfig[],
  override: PublisherConfig[],
): PublisherConfig[] {
  const byName = new Map<string, PublisherConfig>();
  for (const pub of base) {
    byName.set(pub.name, { ...pub, requireGates: [...pub.requireGates] });
  }
  for (const pub of override) {
    const existing = byName.get(pub.name);
    if (existing) {
      // Policy-safe merge: additive union on requireGates so downstream cannot drop required gates
      const combinedGates = Array.from(new Set([...existing.requireGates, ...pub.requireGates]));
      byName.set(pub.name, {
        ...existing,
        ...pub,
        requireGates: combinedGates,
        options: { ...existing.options, ...pub.options },
      });
    } else {
      byName.set(pub.name, { ...pub, requireGates: [...pub.requireGates] });
    }
  }
  return Array.from(byName.values());
}

/**
 * Policy-safe deterministic merge of a base OCI Factory Pack with local overrides.
 * - Sandboxes override by ID.
 * - Triggers append (cannot drop inherited triggers).
 * - Publisher requireGates union (cannot remove mandatory base gates).
 * - Budgets take the stricter limit when both base and override specify one.
 */
export function mergeFactoryManifests(
  base: FactoryManifest,
  override: FactoryManifest,
): FactoryManifest {
  const mergedSteps =
    override.config.workflow.steps.length > 0
      ? override.config.workflow.steps
      : base.config.workflow.steps;

  return {
    apiVersion: override.apiVersion,
    kind: "Factory",
    metadata: {
      name: override.metadata.name,
      labels: {
        ...base.metadata.labels,
        ...override.metadata.labels,
      },
    },
    config: {
      extends: override.config.extends,
      blueprint: override.config.blueprint ?? base.config.blueprint,
      taskSchema: override.config.taskSchema ?? base.config.taskSchema,
      plugins: mergePlugins(base.config.plugins ?? [], override.config.plugins ?? []),
      hooks: mergeHooks(base.config.hooks, override.config.hooks),
      sandboxes: {
        ...base.config.sandboxes,
        ...override.config.sandboxes,
      },
      workflow: {
        budget: mergeBudgets(base.config.workflow.budget, override.config.workflow.budget),
        steps: mergedSteps,
      },
      triggers: [...base.config.triggers, ...override.config.triggers],
      publishers: mergePublishers(base.config.publishers, override.config.publishers),
    },
  };
}

/**
 * Additive merge for Gates: base org gates are always retained alongside local gates.
 */
export function mergeGates(baseGates: GateManifest[], localGates: GateManifest[]): GateManifest[] {
  const seen = new Set(baseGates.map((g) => g.metadata.name));
  const result = [...baseGates];
  for (const gate of localGates) {
    if (!seen.has(gate.metadata.name)) {
      result.push(gate);
      seen.add(gate.metadata.name);
    }
  }
  return result;
}
