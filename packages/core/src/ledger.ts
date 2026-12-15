import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import {
  IN_TOTO_STATEMENT_TYPE,
  PREDICATE_TYPES,
  type AgentTracePredicate,
  type ArtifactRef,
  type EvalSummaryPredicate,
  type InTotoStatement,
  type InTotoSubject,
  type LedgerSummaryView,
  type SignedAttestation,
  type SlsaProvenancePredicate,
  type VulnSummaryPredicate,
} from "@open-factory/spec";
import { toSigstoreBundle, type SigstoreBundleV03 } from "./sigstore.js";

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : canonicalize(v))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(",")}}`;
}

export class LedgerSigner {
  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;
  readonly keyId: string;

  constructor(privateKeyPem?: string) {
    if (privateKeyPem) {
      this.privateKey = createPrivateKey(privateKeyPem);
      this.publicKey = createPublicKey(this.privateKey);
    } else {
      const pair = generateKeyPairSync("ed25519");
      this.privateKey = pair.privateKey;
      this.publicKey = pair.publicKey;
    }

    const pubDer = this.publicKey.export({ format: "der", type: "spki" });
    this.keyId = `ed25519:${createHash("sha256").update(pubDer).digest("hex").slice(0, 16)}`;
  }

  static loadOrCreate(keyDir: string): LedgerSigner {
    const keyPath = path.join(keyDir, "control-plane-ed25519.pem");
    if (existsSync(keyPath)) {
      return new LedgerSigner(readFileSync(keyPath, "utf8"));
    }
    mkdirSync(keyDir, { recursive: true });
    const signer = new LedgerSigner();
    const pem = signer.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    writeFileSync(keyPath, pem, { mode: 0o600 });
    return signer;
  }

  signStatement(
    runId: string,
    stepId: string,
    statement: InTotoStatement,
  ): SignedAttestation {
    const normalized = JSON.parse(JSON.stringify(statement)) as InTotoStatement;
    const payload = Buffer.from(canonicalize(normalized), "utf8");
    const sig = cryptoSign(null, payload, this.privateKey).toString("base64");

    return {
      id: `att_${randomUUID().slice(0, 12)}`,
      runId,
      stepId,
      statement: normalized,
      algorithm: "ed25519",
      keyId: this.keyId,
      signature: sig,
      signedAt: new Date().toISOString(),
    };
  }

  verifyAttestation(attestation: SignedAttestation): boolean {
    if (attestation.keyId !== this.keyId) {
      return false;
    }
    const payload = Buffer.from(canonicalize(attestation.statement), "utf8");
    const sig = Buffer.from(attestation.signature, "base64");
    return cryptoVerify(null, payload, this.publicKey, sig);
  }

  exportSigstoreBundle(attestation: SignedAttestation): SigstoreBundleV03 {
    return toSigstoreBundle(attestation, this.privateKey);
  }

  getPublicKey(): KeyObject {
    return this.publicKey;
  }

  private artifactsToSubjects(artifacts: ArtifactRef[]): InTotoSubject[] {
    if (artifacts.length === 0) {
      return [
        {
          name: "empty-output",
          digest: { sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
        },
      ];
    }
    return artifacts.map((a) => ({
      name: a.name,
      digest: { sha256: a.digest.slice("sha256:".length) },
    }));
  }

  signAgentTrace(
    runId: string,
    stepId: string,
    artifacts: ArtifactRef[],
    predicate: AgentTracePredicate,
  ): SignedAttestation {
    return this.signStatement(runId, stepId, {
      _type: IN_TOTO_STATEMENT_TYPE,
      subject: this.artifactsToSubjects(artifacts),
      predicateType: PREDICATE_TYPES.AGENT_TRACE_V1,
      predicate: predicate as unknown as Record<string, unknown>,
    });
  }

  signSlsaProvenance(
    runId: string,
    stepId: string,
    artifacts: ArtifactRef[],
    predicate: SlsaProvenancePredicate,
  ): SignedAttestation {
    return this.signStatement(runId, stepId, {
      _type: IN_TOTO_STATEMENT_TYPE,
      subject: this.artifactsToSubjects(artifacts),
      predicateType: PREDICATE_TYPES.SLSA_PROVENANCE_V1,
      predicate: predicate as unknown as Record<string, unknown>,
    });
  }

  signEvalSummary(
    runId: string,
    stepId: string,
    artifacts: ArtifactRef[],
    predicate: EvalSummaryPredicate,
  ): SignedAttestation {
    return this.signStatement(runId, stepId, {
      _type: IN_TOTO_STATEMENT_TYPE,
      subject: this.artifactsToSubjects(artifacts),
      predicateType: PREDICATE_TYPES.EVAL_SUMMARY_V1,
      predicate: predicate as unknown as Record<string, unknown>,
    });
  }

  signVulnSummary(
    runId: string,
    stepId: string,
    artifacts: ArtifactRef[],
    predicate: VulnSummaryPredicate,
  ): SignedAttestation {
    return this.signStatement(runId, stepId, {
      _type: IN_TOTO_STATEMENT_TYPE,
      subject: this.artifactsToSubjects(artifacts),
      predicateType: PREDICATE_TYPES.VULN_SUMMARY_V1,
      predicate: predicate as unknown as Record<string, unknown>,
    });
  }

  /**
   * Signs an untrusted worker self-report under `worker-claim/v1` so security Gates
   * can distinguish untrusted worker claims from authoritative Control-Plane facts.
   */
  signWorkerClaim(
    runId: string,
    stepId: string,
    artifacts: ArtifactRef[],
    claimType: string,
    claim: Record<string, unknown>,
  ): SignedAttestation {
    return this.signStatement(runId, stepId, {
      _type: IN_TOTO_STATEMENT_TYPE,
      subject: this.artifactsToSubjects(artifacts),
      predicateType: PREDICATE_TYPES.WORKER_CLAIM_V1,
      predicate: {
        runId,
        stepId,
        claimType,
        untrustedWorkerReport: true,
        claim,
      },
    });
  }

  buildSummaryView(runId: string, attestations: SignedAttestation[]): LedgerSummaryView {
    let minSlsaLevel: number | undefined;
    let verifiedSignerCount = 0;
    const predicateTypes = new Set<string>();
    const summaries: LedgerSummaryView["summaries"] = {};

    for (const att of attestations) {
      if (!this.verifyAttestation(att)) {
        continue;
      }
      verifiedSignerCount += 1;
      predicateTypes.add(att.statement.predicateType);

      if (att.statement.predicateType === PREDICATE_TYPES.SLSA_PROVENANCE_V1) {
        const pred = att.statement.predicate as unknown as SlsaProvenancePredicate;
        const level = pred.runDetails?.builder?.slsaBuildLevel ?? 0;
        minSlsaLevel = minSlsaLevel === undefined ? level : Math.min(minSlsaLevel, level);
      }

      if (att.statement.predicateType === PREDICATE_TYPES.EVAL_SUMMARY_V1) {
        const pred = att.statement.predicate as unknown as EvalSummaryPredicate;
        summaries.eval = {
          passed: pred.passed,
          passRate: pred.passRate,
          isolated: pred.isolated,
          verificationModel: pred.verificationModel,
          metrics: pred.metrics ?? {},
        };
      }

      if (att.statement.predicateType === PREDICATE_TYPES.VULN_SUMMARY_V1) {
        const pred = att.statement.predicate as unknown as VulnSummaryPredicate;
        summaries.sbom = {
          criticalVulns: pred.criticalVulns,
          highVulns: pred.highVulns ?? 0,
          mediumVulns: pred.mediumVulns ?? 0,
          lowVulns: pred.lowVulns ?? 0,
        };
      }
    }

    return {
      runId,
      slsaBuildLevel: minSlsaLevel ?? 0,
      verifiedSignerCount,
      predicateTypes: Array.from(predicateTypes),
      summaries,
      attestations,
    };
  }
}
