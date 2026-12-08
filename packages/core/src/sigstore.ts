import {
  createHash,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import type { InTotoStatement, SignedAttestation } from "@open-factory/spec";

export const DSSE_PAYLOAD_TYPE_IN_TOTO = "application/vnd.in-toto+json" as const;
export const SIGSTORE_BUNDLE_MEDIA_TYPE =
  "application/vnd.dev.sigstore.bundle.v0.3+json" as const;

export interface DsseSignature {
  keyid: string;
  sig: string;
}

export interface DsseEnvelope {
  payloadType: string;
  payload: string; // base64
  signatures: DsseSignature[];
}

export interface SigstoreBundleV03 {
  mediaType: typeof SIGSTORE_BUNDLE_MEDIA_TYPE;
  verificationMaterial: {
    publicKey: {
      hint: string;
    };
    tlogEntries: Array<{
      logIndex?: string;
      integratedTime?: string;
    }>;
  };
  dsseEnvelope: DsseEnvelope;
}

/**
 * DSSE Pre-Authentication Encoding (PAE):
 * "DSSEv1 " + len(type) + " " + type + " " + len(body) + " " + body
 */
export function dssePae(payloadType: string, payloadBytes: Buffer): Buffer {
  const typeBytes = Buffer.from(payloadType, "utf8");
  const prefix = Buffer.from(
    `DSSEv1 ${typeBytes.byteLength} ${payloadType} ${payloadBytes.byteLength} `,
    "utf8",
  );
  return Buffer.concat([prefix, payloadBytes]);
}

export function signDsseEnvelope(
  statement: InTotoStatement,
  privateKey: KeyObject,
  keyId: string,
): DsseEnvelope {
  const payloadBytes = Buffer.from(JSON.stringify(statement), "utf8");
  const pae = dssePae(DSSE_PAYLOAD_TYPE_IN_TOTO, payloadBytes);
  const sig = cryptoSign(null, pae, privateKey).toString("base64");
  return {
    payloadType: DSSE_PAYLOAD_TYPE_IN_TOTO,
    payload: payloadBytes.toString("base64"),
    signatures: [{ keyid: keyId, sig }],
  };
}

export function verifyDsseEnvelope(envelope: DsseEnvelope, publicKey: KeyObject): boolean {
  if (!envelope.signatures || envelope.signatures.length === 0) return false;
  const payloadBytes = Buffer.from(envelope.payload, "base64");
  const pae = dssePae(envelope.payloadType, payloadBytes);
  return envelope.signatures.some((s) =>
    cryptoVerify(null, pae, publicKey, Buffer.from(s.sig, "base64")),
  );
}

/**
 * Exports a Control Plane SignedAttestation into a standard Sigstore v0.3 DSSE bundle
 * ready for OCI Referrers storage or offline verification with Sigstore/in-toto tooling.
 */
export function toSigstoreBundle(
  attestation: SignedAttestation,
  privateKey: KeyObject,
): SigstoreBundleV03 {
  const pubKey = createPublicKey(privateKey);
  const pubDer = pubKey.export({ format: "der", type: "spki" });
  const keyHint = createHash("sha256").update(pubDer).digest("hex").slice(0, 16);
  const dsseEnvelope = signDsseEnvelope(attestation.statement, privateKey, attestation.keyId);

  return {
    mediaType: SIGSTORE_BUNDLE_MEDIA_TYPE,
    verificationMaterial: {
      publicKey: { hint: keyHint },
      tlogEntries: [],
    },
    dsseEnvelope,
  };
}
