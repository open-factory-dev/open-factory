import {
  SPI_VERSION,
  type EvaluateGateRequest,
  type GateDecision,
  type GateEvaluator,
  type GateManifest,
  type GateRule,
  type LedgerSummaryView,
  type PolicyViolation,
} from "@open-factory/spec";

function resolvePath(root: Record<string, unknown>, dotPath: string): unknown {
  const parts = dotPath.split(".");
  let current: unknown = root;
  for (const part of parts) {
    if (current === null || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function compareRule(actual: unknown, op: GateRule["op"], expected: GateRule["value"]): boolean {
  if (actual === undefined || actual === null) return false; // fail-closed
  switch (op) {
    case "==":
      return actual === expected;
    case "!=":
      return actual !== expected;
    case ">=":
      return typeof actual === "number" && typeof expected === "number" && actual >= expected;
    case ">":
      return typeof actual === "number" && typeof expected === "number" && actual > expected;
    case "<=":
      return typeof actual === "number" && typeof expected === "number" && actual <= expected;
    case "<":
      return typeof actual === "number" && typeof expected === "number" && actual < expected;
    default:
      return false;
  }
}

export class BuiltinGateEvaluator implements GateEvaluator {
  readonly handshake = {
    spiVersion: SPI_VERSION,
    name: "builtin",
    capabilities: ["gate.rules", "gate.completeness"],
  };

  async evaluate(req: EvaluateGateRequest): Promise<GateDecision> {
    const violations: PolicyViolation[] = [];
    let escalate = false;

    const context: Record<string, unknown> = {
      ledger: req.ledger,
      labels: req.factoryLabels,
      publisher: req.publisherName,
    };

    for (const rule of req.gate.spec.rules) {
      const actual = resolvePath(context, rule.field);
      if (!compareRule(actual, rule.op, rule.value)) {
        violations.push({
          gate: req.gate.metadata.name,
          ruleId: rule.id,
          message: `${rule.message} (expected ${rule.field} ${rule.op} ${String(rule.value)}, got ${String(actual)})`,
        });
        if (rule.onFail === "ESCALATE_HUMAN") {
          escalate = true;
        }
      }
    }

    if (violations.length === 0) {
      return { verdict: "ALLOW", violations: [] };
    }

    return {
      verdict: escalate && violations.every((v) => {
        const rule = req.gate.spec.rules.find((r) => r.id === v.ruleId);
        return rule?.onFail === "ESCALATE_HUMAN";
      })
        ? "ESCALATE_HUMAN"
        : "DENY",
      violations,
    };
  }
}

export function gateMatchesTarget(
  gate: GateManifest,
  factoryLabels: Record<string, string>,
  publisherName: string,
  explicitRequiredGates: string[],
  repoId?: string,
): boolean {
  if (explicitRequiredGates.includes(gate.metadata.name)) {
    return true;
  }

  const { matchLabels, matchPublisher, matchRepo } = gate.spec.selector;
  const hasSelector =
    Boolean(matchLabels && Object.keys(matchLabels).length > 0) ||
    Boolean(matchPublisher) ||
    Boolean(matchRepo);
  if (!hasSelector) return false;

  if (matchPublisher && matchPublisher !== publisherName) {
    return false;
  }
  if (matchRepo && matchRepo !== repoId) {
    return false;
  }
  if (matchLabels) {
    for (const [k, v] of Object.entries(matchLabels)) {
      if (factoryLabels[k] !== v) {
        return false;
      }
    }
  }
  return true;
}

export class GateBroker {
  private readonly evaluators = new Map<string, GateEvaluator>();

  constructor(evaluators: GateEvaluator[] = [new BuiltinGateEvaluator()]) {
    for (const ev of evaluators) {
      this.evaluators.set(ev.handshake.name, ev);
    }
  }

  registerEvaluator(evaluator: GateEvaluator): void {
    this.evaluators.set(evaluator.handshake.name, evaluator);
  }

  async evaluateForPublisher(params: {
    gates: GateManifest[];
    requiredGateNames: string[];
    factoryLabels: Record<string, string>;
    publisherName: string;
    repoId?: string;
    requireAtLeastOneGate?: boolean;
    ledger: LedgerSummaryView;
  }): Promise<{
    verdict: GateDecision["verdict"];
    results: Array<{ gateName: string; decision: GateDecision }>;
  }> {
    const matched = params.gates.filter((g) =>
      gateMatchesTarget(
        g,
        params.factoryLabels,
        params.publisherName,
        params.requiredGateNames,
        params.repoId,
      ),
    );

    const results: Array<{ gateName: string; decision: GateDecision }> = [];

    // Fail-closed if a publisher explicitly requires a gate that is not loaded
    for (const reqName of params.requiredGateNames) {
      if (!params.gates.some((g) => g.metadata.name === reqName)) {
        results.push({
          gateName: reqName,
          decision: {
            verdict: "DENY",
            violations: [
              {
                gate: reqName,
                ruleId: "completeness.missing-gate",
                message: `Required gate "${reqName}" is not loaded in the policy bundle`,
              },
            ],
          },
        });
      }
    }

    for (const gate of matched) {
      const completenessViolations = this.checkCompleteness(gate, params.ledger);
      if (completenessViolations.length > 0) {
        results.push({
          gateName: gate.metadata.name,
          decision: {
            verdict: "DENY",
            violations: completenessViolations,
          },
        });
        continue;
      }

      const evaluator = this.evaluators.get(gate.spec.engine);
      if (!evaluator) {
        results.push({
          gateName: gate.metadata.name,
          decision: {
            verdict: "DENY",
            violations: [
              {
                gate: gate.metadata.name,
                ruleId: "engine.missing",
                message: `No GateEvaluator registered for engine "${gate.spec.engine}"`,
              },
            ],
          },
        });
        continue;
      }

      const decision = await evaluator.evaluate({
        gate,
        ledger: params.ledger,
        factoryLabels: params.factoryLabels,
        publisherName: params.publisherName,
      });
      results.push({ gateName: gate.metadata.name, decision });
    }

    // Fail-closed when --require-gates is active and 0 gates are loaded (e.g. repo deleted its gates/ dir)
    if (params.requireAtLeastOneGate && params.gates.length === 0 && results.length === 0) {
      results.push({
        gateName: "policy-coverage",
        decision: {
          verdict: "DENY",
          violations: [
            {
              gate: "policy-coverage",
              ruleId: "policy.no-gates-loaded",
              message: `Publisher "${params.publisherName}" denied: --require-gates is enabled but 0 policy gates are loaded`,
            },
          ],
        },
      });
    }

    // Fail-closed: if policy gates are loaded, a publisher cannot bypass them by relabeling
    // the factory or removing requireGates so that zero gates match.
    if (params.gates.length > 0 && matched.length === 0 && results.length === 0) {
      results.push({
        gateName: "policy-coverage",
        decision: {
          verdict: "DENY",
          violations: [
            {
              gate: "policy-coverage",
              ruleId: "policy.no-matching-gate",
              message: `Publisher "${params.publisherName}" matched 0 of ${params.gates.length} loaded policy gate(s) — fail-closed`,
            },
          ],
        },
      });
    }

    if (results.some((r) => r.decision.verdict === "DENY")) {
      return { verdict: "DENY", results };
    }
    if (results.some((r) => r.decision.verdict === "ESCALATE_HUMAN")) {
      return { verdict: "ESCALATE_HUMAN", results };
    }
    return { verdict: "ALLOW", results };
  }

  private checkCompleteness(
    gate: GateManifest,
    ledger: LedgerSummaryView,
  ): PolicyViolation[] {
    const violations: PolicyViolation[] = [];

    // Every attestation in the Ledger must pass Control Plane signature verification
    if (ledger.attestations.length === 0) {
      violations.push({
        gate: gate.metadata.name,
        ruleId: "completeness.empty-ledger",
        message: "Ledger contains zero signed attestations",
      });
    } else if (ledger.verifiedSignerCount !== ledger.attestations.length) {
      violations.push({
        gate: gate.metadata.name,
        ruleId: "completeness.invalid-signature",
        message: `Only ${ledger.verifiedSignerCount}/${ledger.attestations.length} ledger attestations passed signature verification`,
      });
    }

    for (const requiredPred of gate.spec.requiredPredicates) {
      if (!ledger.predicateTypes.includes(requiredPred)) {
        violations.push({
          gate: gate.metadata.name,
          ruleId: "completeness.missing-predicate",
          message: `Missing required signed predicate "${requiredPred}" in Ledger`,
        });
      }
    }

    return violations;
  }
}
