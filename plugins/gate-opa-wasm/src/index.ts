import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { loadPolicy, type LoadedPolicy } from "@open-policy-agent/opa-wasm";
import {
  SPI_VERSION,
  type EvaluateGateRequest,
  type GateDecision,
  type GateEvaluator,
  type PolicyViolation,
} from "@open-factory/spec";

const execFileAsync = promisify(execFile);

export interface OpaPolicyInstance {
  evaluate(input: unknown, entrypoint?: number | string): unknown;
}

export type OpaPolicyLoader = (wasmBytes: Uint8Array) => Promise<OpaPolicyInstance>;

export interface OpaStructuredResult {
  allow?: boolean;
  escalate?: boolean;
  violations?: Array<string | { ruleId?: string; message: string }>;
}

/**
 * Pure interpreter converting OPA WASM evaluation result sets into a fail-closed GateDecision.
 */
export function interpretOpaResult(gateName: string, rawResultSet: unknown): GateDecision {
  if (!Array.isArray(rawResultSet) || rawResultSet.length === 0) {
    return {
      verdict: "DENY",
      violations: [
        {
          gate: gateName,
          ruleId: "opa.empty-result",
          message: "OPA WASM policy returned an empty result set (fail-closed)",
        },
      ],
    };
  }

  const first = rawResultSet[0] as { result?: unknown } | undefined;
  const val = first?.result;

  if (val === true) {
    return { verdict: "ALLOW", violations: [] };
  }

  if (val === false || val === undefined || val === null) {
    return {
      verdict: "DENY",
      violations: [
        {
          gate: gateName,
          ruleId: "opa.denied",
          message: "OPA WASM policy evaluated to false/undefined",
        },
      ],
    };
  }

  if (typeof val === "object") {
    const obj = val as OpaStructuredResult;
    if (obj.allow === true) {
      return { verdict: "ALLOW", violations: [] };
    }

    const violations: PolicyViolation[] = (obj.violations ?? []).map((v, idx) =>
      typeof v === "string"
        ? { gate: gateName, ruleId: `opa.violation-${idx + 1}`, message: v }
        : {
            gate: gateName,
            ruleId: v.ruleId ?? `opa.violation-${idx + 1}`,
            message: v.message,
          },
    );

    if (violations.length === 0) {
      violations.push({
        gate: gateName,
        ruleId: "opa.denied",
        message: obj.escalate
          ? "OPA WASM policy requested human escalation"
          : "OPA WASM policy returned allow=false",
      });
    }

    return {
      verdict: obj.escalate ? "ESCALATE_HUMAN" : "DENY",
      violations,
    };
  }

  return {
    verdict: "DENY",
    violations: [
      {
        gate: gateName,
        ruleId: "opa.invalid-result",
        message: `Unexpected OPA WASM result type: ${typeof val}`,
      },
    ],
  };
}

/**
 * Compiles inline Rego source to a WASM binary using the `opa` CLI (when installed locally).
 */
async function compileRegoWithOpaCli(regoSource: string): Promise<Buffer> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "open-factory-opa-compile-"));
  try {
    const regoPath = path.join(tmpDir, "policy.rego");
    const bundlePath = path.join(tmpDir, "bundle.tar.gz");
    await writeFile(regoPath, regoSource, "utf8");

    await execFileAsync("opa", [
      "build",
      "-t",
      "wasm",
      "-e",
      "gate/allow",
      "-o",
      bundlePath,
      regoPath,
    ]);

    await execFileAsync("tar", ["-xzf", bundlePath, "-C", tmpDir, "/policy.wasm"]).catch(
      async () => {
        await execFileAsync("tar", ["-xzf", bundlePath, "-C", tmpDir, "policy.wasm"]);
      },
    );

    const wasmPath = path.join(tmpDir, "policy.wasm");
    return await readFile(wasmPath);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Pure, memory-safe, zero-network OPA WebAssembly GateEvaluator plugin (`engine: "opa-wasm"`).
 * Evaluates signed Ledger summary metadata inside WebAssembly at sub-millisecond latency.
 */
export class OpaWasmGateEvaluator implements GateEvaluator {
  readonly handshake = {
    spiVersion: SPI_VERSION,
    name: "opa-wasm",
    capabilities: ["gate.opa-wasm", "gate.rego.v1"],
  };

  private readonly workspaceRoot: string;
  private readonly loader: OpaPolicyLoader;
  private readonly policyCache = new Map<string, OpaPolicyInstance>();

  constructor(workspaceRoot = process.cwd(), loader?: OpaPolicyLoader) {
    this.workspaceRoot = workspaceRoot;
    this.loader =
      loader ??
      (async (bytes: Uint8Array): Promise<LoadedPolicy> => {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return loadPolicy(copy.buffer);
      });
  }

  async evaluate(req: EvaluateGateRequest): Promise<GateDecision> {
    const gateName = req.gate.metadata.name;
    let wasmBytes: Buffer;

    try {
      wasmBytes = await this.resolveWasmBytes(req);
    } catch (err) {
      return {
        verdict: "DENY",
        violations: [
          {
            gate: gateName,
            ruleId: "opa.load-failed",
            message: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }

    const cacheKey = createHash("sha256").update(wasmBytes).digest("hex");
    let policy = this.policyCache.get(cacheKey);
    if (!policy) {
      try {
        policy = await this.loader(wasmBytes);
        this.policyCache.set(cacheKey, policy);
      } catch (err) {
        return {
          verdict: "DENY",
          violations: [
            {
              gate: gateName,
              ruleId: "opa.wasm-instantiate-failed",
              message: `Failed to instantiate OPA WASM module: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    }

    const input = {
      ledger: req.ledger,
      labels: req.factoryLabels,
      publisher: req.publisherName,
    };

    try {
      const resultSet = policy.evaluate(input);
      return interpretOpaResult(gateName, resultSet);
    } catch (err) {
      return {
        verdict: "DENY",
        violations: [
          {
            gate: gateName,
            ruleId: "opa.eval-error",
            message: `OPA WASM evaluation error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  }

  private async resolveWasmBytes(req: EvaluateGateRequest): Promise<Buffer> {
    const { wasmPath, policy } = req.gate.spec;

    if (wasmPath) {
      const resolved = path.resolve(this.workspaceRoot, wasmPath);
      if (!existsSync(resolved)) {
        throw new Error(`OPA WASM bundle not found at "${resolved}"`);
      }
      return readFile(resolved);
    }

    if (policy?.startsWith("base64:")) {
      return Buffer.from(policy.slice("base64:".length).trim(), "base64");
    }

    if (policy && policy.trim().length > 0) {
      try {
        return await compileRegoWithOpaCli(policy);
      } catch (err) {
        throw new Error(
          `Gate "${req.gate.metadata.name}" uses inline Rego without a precompiled wasmPath, and compiling via 'opa' CLI failed (${err instanceof Error ? err.message : String(err)}). Precompile with 'opa build -t wasm -e gate/allow' and set spec.wasmPath.`,
        );
      }
    }

    throw new Error(
      `Gate "${req.gate.metadata.name}" (engine: opa-wasm) must specify spec.wasmPath or spec.policy`,
    );
  }
}
