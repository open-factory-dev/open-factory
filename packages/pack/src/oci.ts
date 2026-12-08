import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Digest } from "@open-factory/spec";

const execFileAsync = promisify(execFile);

export const OCI_MEDIA_TYPES = {
  IMAGE_MANIFEST: "application/vnd.oci.image.manifest.v1+json",
  PACK_ARTIFACT: "application/vnd.factory.pack.v1+json",
  PACK_CONFIG: "application/vnd.factory.pack.config.v1+json",
  WORKFLOW_LAYER: "application/vnd.factory.workflow.v1+yaml",
  BLUEPRINT_LAYER: "application/vnd.factory.blueprint.v1+tar.gzip",
  GATES_LAYER: "application/vnd.factory.gates.v1+yaml",
  GATES_WASM_LAYER: "application/vnd.factory.gates.v1+wasm",
} as const;

export interface OciDescriptor {
  mediaType: string;
  digest: Digest;
  size: number;
  annotations?: Record<string, string>;
}

export interface OciPackManifest {
  schemaVersion: 2;
  mediaType: typeof OCI_MEDIA_TYPES.IMAGE_MANIFEST;
  artifactType: typeof OCI_MEDIA_TYPES.PACK_ARTIFACT;
  config: OciDescriptor;
  layers: OciDescriptor[];
  annotations?: Record<string, string>;
}

export interface BuiltOciPack {
  manifest: OciPackManifest;
  manifestBytes: Buffer;
  manifestDigest: Digest;
  configBytes: Buffer;
  blobs: Map<Digest, Buffer>;
}

export function sha256Digest(payload: Buffer | string): Digest {
  const buf = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  return `sha256:${createHash("sha256").update(buf).digest("hex")}` as Digest;
}

export function buildOciDescriptor(
  mediaType: string,
  payload: Buffer | string,
  annotations?: Record<string, string>,
): OciDescriptor {
  const buf = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  return {
    mediaType,
    digest: sha256Digest(buf),
    size: buf.byteLength,
    ...(annotations ? { annotations } : {}),
  };
}

export function buildOciPackManifest(params: {
  name: string;
  version: string;
  layers: OciDescriptor[];
  annotations?: Record<string, string>;
}): { manifest: OciPackManifest; configBytes: Buffer } {
  const configBytes = Buffer.from(
    JSON.stringify({
      name: params.name,
      version: params.version,
      created: new Date().toISOString(),
    }),
    "utf8",
  );
  const manifest: OciPackManifest = {
    schemaVersion: 2,
    mediaType: OCI_MEDIA_TYPES.IMAGE_MANIFEST,
    artifactType: OCI_MEDIA_TYPES.PACK_ARTIFACT,
    config: buildOciDescriptor(OCI_MEDIA_TYPES.PACK_CONFIG, configBytes),
    layers: params.layers,
    ...(params.annotations ? { annotations: params.annotations } : {}),
  };
  return { manifest, configBytes };
}

export interface ParsedOciRef {
  scheme: "https" | "http";
  registry: string;
  repository: string;
  reference: string;
}

export function parseOciRef(ref: string): ParsedOciRef {
  let scheme: "https" | "http" = "https";
  let stripped = ref;
  if (stripped.startsWith("oci+http://")) {
    scheme = "http";
    stripped = stripped.slice("oci+http://".length);
  } else if (stripped.startsWith("oci://")) {
    stripped = stripped.slice("oci://".length);
  }

  const slashIdx = stripped.indexOf("/");
  if (slashIdx <= 0) {
    throw new Error(`Invalid OCI reference (missing registry/repository): "${ref}"`);
  }
  const registry = stripped.slice(0, slashIdx);
  if (registry.startsWith("localhost:") || registry.startsWith("127.0.0.1:")) {
    scheme = "http";
  }
  const rest = stripped.slice(slashIdx + 1);

  const atIdx = rest.indexOf("@");
  if (atIdx > 0) {
    return {
      scheme,
      registry,
      repository: rest.slice(0, atIdx),
      reference: rest.slice(atIdx + 1),
    };
  }

  const colonIdx = rest.lastIndexOf(":");
  if (colonIdx > 0) {
    return {
      scheme,
      registry,
      repository: rest.slice(0, colonIdx),
      reference: rest.slice(colonIdx + 1),
    };
  }

  return { scheme, registry, repository: rest, reference: "latest" };
}

/**
 * Bundles a local factory directory (`factory.yaml` + optional `gates/*`) into an OCI v1.1 Pack.
 */
export async function buildOciPackFromFile(
  factoryFilePath: string,
  version = "0.1.0",
): Promise<BuiltOciPack> {
  const absFactory = path.resolve(factoryFilePath);
  const packDir = path.dirname(absFactory);
  const factoryBytes = await readFile(absFactory);
  const blobs = new Map<Digest, Buffer>();
  const layers: OciDescriptor[] = [];

  const wfDesc = buildOciDescriptor(OCI_MEDIA_TYPES.WORKFLOW_LAYER, factoryBytes, {
    "org.opencontainers.image.title": "factory.yaml",
  });
  layers.push(wfDesc);
  blobs.set(wfDesc.digest, factoryBytes);

  const gatesDir = path.join(packDir, "gates");
  if (existsSync(gatesDir)) {
    const entries = (await readdir(gatesDir)).sort();
    for (const file of entries) {
      if (!file.endsWith(".yaml") && !file.endsWith(".yml") && !file.endsWith(".wasm")) continue;
      const bytes = await readFile(path.join(gatesDir, file));
      const mediaType = file.endsWith(".wasm")
        ? OCI_MEDIA_TYPES.GATES_WASM_LAYER
        : OCI_MEDIA_TYPES.GATES_LAYER;
      const desc = buildOciDescriptor(mediaType, bytes, {
        "org.opencontainers.image.title": `gates/${file}`,
      });
      layers.push(desc);
      blobs.set(desc.digest, bytes);
    }
  }

  const { manifest, configBytes } = buildOciPackManifest({
    name: path.basename(packDir),
    version,
    layers,
  });
  blobs.set(manifest.config.digest, configBytes);

  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
  const manifestDigest = sha256Digest(manifestBytes);

  return {
    manifest,
    manifestBytes,
    manifestDigest,
    configBytes,
    blobs,
  };
}

/**
 * Writes a built OCI Pack as an OCI Image Layout directory on disk.
 */
export async function writeOciPackLayout(pack: BuiltOciPack, outDir: string): Promise<void> {
  const blobsDir = path.join(outDir, "blobs", "sha256");
  await mkdir(blobsDir, { recursive: true });
  await writeFile(path.join(outDir, "oci-layout"), JSON.stringify({ imageLayoutVersion: "1.0.0" }));

  for (const [digest, bytes] of pack.blobs.entries()) {
    const hex = digest.slice("sha256:".length);
    await writeFile(path.join(blobsDir, hex), bytes);
  }
  await writeFile(
    path.join(blobsDir, pack.manifestDigest.slice("sha256:".length)),
    pack.manifestBytes,
  );
  await writeFile(
    path.join(outDir, "index.json"),
    JSON.stringify(
      {
        schemaVersion: 2,
        manifests: [
          {
            mediaType: OCI_MEDIA_TYPES.IMAGE_MANIFEST,
            digest: pack.manifestDigest,
            size: pack.manifestBytes.byteLength,
          },
        ],
      },
      null,
      2,
    ),
  );
}

/**
 * Thin OCI Distribution v1.1 HEAD resolver for pinning mutable tags to immutable sha256 digests.
 */
export async function resolveOciManifestDigest(
  ref: string,
  authToken?: string,
): Promise<Digest> {
  const { scheme, registry, repository, reference } = parseOciRef(ref);
  if (reference.startsWith("sha256:")) {
    return reference as Digest;
  }

  const url = `${scheme}://${registry}/v2/${repository}/manifests/${reference}`;
  const headers: Record<string, string> = {
    Accept: OCI_MEDIA_TYPES.IMAGE_MANIFEST,
  };
  if (authToken) {
    headers["Authorization"] = `Bearer ${authToken}`;
  }

  const res = await fetch(url, { method: "HEAD", headers });
  if (!res.ok) {
    throw new Error(`OCI manifest HEAD failed (${res.status}) for ${ref}`);
  }
  const digest = res.headers.get("docker-content-digest");
  if (!digest || !digest.startsWith("sha256:")) {
    throw new Error(`Registry did not return a valid sha256 digest header for ${ref}`);
  }
  return digest as Digest;
}

function authHeaders(authToken?: string): Record<string, string> {
  return authToken ? { Authorization: `Bearer ${authToken}` } : {};
}

async function uploadOciBlob(
  baseUrl: string,
  repository: string,
  digest: Digest,
  bytes: Buffer,
  authToken?: string,
): Promise<void> {
  const headRes = await fetch(`${baseUrl}/v2/${repository}/blobs/${digest}`, {
    method: "HEAD",
    headers: authHeaders(authToken),
  });
  if (headRes.ok) return;

  const initRes = await fetch(`${baseUrl}/v2/${repository}/blobs/uploads/`, {
    method: "POST",
    headers: authHeaders(authToken),
  });
  if (initRes.status !== 202 && !initRes.ok) {
    throw new Error(`OCI blob upload init failed (${initRes.status}) for ${digest}`);
  }

  const location = initRes.headers.get("location");
  if (!location) {
    throw new Error(`OCI registry did not return Location header for blob upload`);
  }

  const uploadUrl = new URL(location, baseUrl);
  uploadUrl.searchParams.set("digest", digest);

  const putRes = await fetch(uploadUrl.toString(), {
    method: "PUT",
    headers: {
      ...authHeaders(authToken),
      "Content-Type": "application/octet-stream",
      "Content-Length": String(bytes.byteLength),
    },
    body: new Uint8Array(bytes),
  });
  if (!putRes.ok) {
    throw new Error(`OCI blob PUT failed (${putRes.status}) for ${digest}`);
  }
}

/**
 * Pushes an OCI Factory Pack to an OCI Distribution v1.1 registry (GHCR, ECR, Harbor, or localhost).
 */
export async function pushOciPack(
  factoryFilePath: string,
  ociRef: string,
  authToken?: string,
): Promise<{ digest: Digest; layerCount: number; ref: string }> {
  const { scheme, registry, repository, reference } = parseOciRef(ociRef);
  const baseUrl = `${scheme}://${registry}`;
  const pack = await buildOciPackFromFile(factoryFilePath, reference);

  for (const [digest, bytes] of pack.blobs.entries()) {
    await uploadOciBlob(baseUrl, repository, digest, bytes, authToken);
  }

  const putManifestRes = await fetch(
    `${baseUrl}/v2/${repository}/manifests/${reference}`,
    {
      method: "PUT",
      headers: {
        ...authHeaders(authToken),
        "Content-Type": OCI_MEDIA_TYPES.IMAGE_MANIFEST,
      },
      body: new Uint8Array(pack.manifestBytes),
    },
  );
  if (!putManifestRes.ok) {
    const errText = await putManifestRes.text();
    throw new Error(`OCI manifest PUT failed (${putManifestRes.status}): ${errText}`);
  }

  const serverDigest = putManifestRes.headers.get("docker-content-digest");
  const digest =
    serverDigest && serverDigest.startsWith("sha256:")
      ? (serverDigest as Digest)
      : pack.manifestDigest;

  return {
    digest,
    layerCount: pack.manifest.layers.length,
    ref: ociRef,
  };
}

/**
 * Pulls an OCI Factory Pack from an OCI Distribution v1.1 registry, verifies every layer's
 * sha256 digest fail-closed, and extracts `factory.yaml` + `gates/*` into `destDir`.
 */
export async function pullOciPack(
  ociRef: string,
  destDir: string,
  authToken?: string,
): Promise<{ digest: Digest; factoryPath: string; extractedFiles: string[] }> {
  const { scheme, registry, repository, reference } = parseOciRef(ociRef);
  const baseUrl = `${scheme}://${registry}`;

  const manifestRes = await fetch(
    `${baseUrl}/v2/${repository}/manifests/${reference}`,
    {
      headers: {
        ...authHeaders(authToken),
        Accept: OCI_MEDIA_TYPES.IMAGE_MANIFEST,
      },
    },
  );
  if (!manifestRes.ok) {
    throw new Error(`OCI manifest GET failed (${manifestRes.status}) for ${ociRef}`);
  }

  const manifestBytes = Buffer.from(await manifestRes.arrayBuffer());
  const actualManifestDigest = sha256Digest(manifestBytes);
  if (reference.startsWith("sha256:") && actualManifestDigest !== reference) {
    throw new Error(
      `OCI manifest digest mismatch for ${ociRef}: expected ${reference}, got ${actualManifestDigest}`,
    );
  }

  const manifest = JSON.parse(manifestBytes.toString("utf8")) as OciPackManifest;
  await mkdir(destDir, { recursive: true });
  const extractedFiles: string[] = [];

  for (const layer of manifest.layers) {
    const blobRes = await fetch(`${baseUrl}/v2/${repository}/blobs/${layer.digest}`, {
      headers: authHeaders(authToken),
    });
    if (!blobRes.ok) {
      throw new Error(`OCI blob GET failed (${blobRes.status}) for ${layer.digest}`);
    }
    const blobBytes = Buffer.from(await blobRes.arrayBuffer());
    const actualDigest = sha256Digest(blobBytes);
    if (actualDigest !== layer.digest) {
      throw new Error(
        `OCI layer integrity violation: expected ${layer.digest}, got ${actualDigest}`,
      );
    }

    const rawTitle =
      layer.annotations?.["org.opencontainers.image.title"] ??
      (layer.mediaType === OCI_MEDIA_TYPES.WORKFLOW_LAYER ? "factory.yaml" : `layer-${layer.digest.slice(7, 15)}`);
    // Prevent path traversal in malicious pack annotations
    const safeRel = path.normalize(rawTitle).replace(/^(\.\.(\/|\\|$))+/, "");
    const targetPath = path.join(destDir, safeRel);
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, blobBytes);
    extractedFiles.push(safeRel);
  }

  const factoryPath = path.join(destDir, "factory.yaml");
  if (!existsSync(factoryPath)) {
    throw new Error(`Pulled OCI Pack "${ociRef}" did not contain a factory.yaml layer`);
  }

  return {
    digest: actualManifestDigest,
    factoryPath,
    extractedFiles,
  };
}

export interface CosignVerifyOptions {
  publicKeyPath?: string;
  certificateIdentityRegexp?: string;
  certificateOidcIssuer?: string;
}

export function buildCosignVerifyArgs(ociRef: string, opts: CosignVerifyOptions = {}): string[] {
  const imageRef = ociRef.startsWith("oci://") ? ociRef.slice("oci://".length) : ociRef;
  const args = ["verify"];
  if (opts.publicKeyPath) {
    args.push("--key", opts.publicKeyPath);
  } else {
    if (opts.certificateIdentityRegexp) {
      args.push("--certificate-identity-regexp", opts.certificateIdentityRegexp);
    }
    if (opts.certificateOidcIssuer) {
      args.push("--certificate-oidc-issuer", opts.certificateOidcIssuer);
    }
  }
  args.push(imageRef);
  return args;
}

/**
 * Verifies an OCI Factory Pack signature via Cosign (keyless OIDC or static public key).
 */
export async function verifyPackCosignSignature(
  ociRef: string,
  opts: CosignVerifyOptions = {},
): Promise<{ verified: boolean; output: string }> {
  const args = buildCosignVerifyArgs(ociRef, opts);
  try {
    const { stdout, stderr } = await execFileAsync("cosign", args, { timeout: 15000 });
    return { verified: true, output: stdout || stderr };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { verified: false, output: msg };
  }
}
