import { createHash, createHmac } from "node:crypto";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ArtifactRef, Digest } from "@open-factory/spec";

export function sha256Buffer(data: Buffer): Digest {
  return `sha256:${createHash("sha256").update(data).digest("hex")}` as Digest;
}

export interface ArtifactRouter {
  put(name: string, content: Buffer | string, mediaType?: string): Promise<ArtifactRef>;
  putFile(name: string, filePath: string, mediaType?: string): Promise<ArtifactRef>;
  get(ref: ArtifactRef): Promise<Buffer>;
  resolveLocalPath(ref: ArtifactRef): string;
  materializeInputs(
    inputs: Record<string, ArtifactRef>,
    destDir: string,
  ): Promise<Record<string, string>>;
}

export class LocalArtifactRouter implements ArtifactRouter {
  readonly casRoot: string;

  constructor(baseDir: string) {
    this.casRoot = path.join(baseDir, "cas", "sha256");
  }

  private blobPathForDigest(digest: Digest): string {
    const hex = digest.slice("sha256:".length);
    return path.join(this.casRoot, hex.slice(0, 2), hex);
  }

  async put(
    name: string,
    content: Buffer | string,
    mediaType = "application/octet-stream",
  ): Promise<ArtifactRef> {
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const digest = sha256Buffer(buf);
    const blobPath = this.blobPathForDigest(digest);

    await mkdir(path.dirname(blobPath), { recursive: true });
    try {
      await stat(blobPath);
    } catch {
      await writeFile(blobPath, buf);
    }

    return {
      name,
      digest,
      mediaType,
      casUri: `file://${blobPath}`,
      sizeBytes: buf.byteLength,
    };
  }

  async putFile(
    name: string,
    filePath: string,
    mediaType = "application/octet-stream",
  ): Promise<ArtifactRef> {
    const buf = await readFile(filePath);
    return this.put(name, buf, mediaType);
  }

  resolveLocalPath(ref: ArtifactRef): string {
    return this.blobPathForDigest(ref.digest);
  }

  async get(ref: ArtifactRef): Promise<Buffer> {
    const blobPath = this.blobPathForDigest(ref.digest);
    const buf = await readFile(blobPath);
    const actual = sha256Buffer(buf);
    if (actual !== ref.digest) {
      throw new Error(
        `CAS integrity violation for "${ref.name}": expected ${ref.digest}, got ${actual}`,
      );
    }
    return buf;
  }

  async materializeInputs(
    inputs: Record<string, ArtifactRef>,
    destDir: string,
  ): Promise<Record<string, string>> {
    await mkdir(destDir, { recursive: true });
    const paths: Record<string, string> = {};

    for (const [key, ref] of Object.entries(inputs)) {
      const safeName = key.replace(/[^a-zA-Z0-9._-]/g, "_");
      const targetPath = path.join(destDir, safeName);
      await this.get(ref);
      await copyFile(this.resolveLocalPath(ref), targetPath);
      paths[key] = targetPath;
    }

    return paths;
  }
}

export interface S3CasOptions {
  endpoint: string; // e.g. https://s3.us-east-1.amazonaws.com or http://127.0.0.1:9000
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix?: string;
  cacheDir: string;
  fetchImpl?: typeof fetch;
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

export function signAwsV4Headers(params: {
  method: string;
  url: URL;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  payloadHash: string;
  now?: Date;
}): Record<string, string> {
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const host = params.url.host;

  const canonicalHeaders =
    `host:${host}\n` +
    `x-amz-content-sha256:${params.payloadHash}\n` +
    `x-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [
    params.method,
    params.url.pathname,
    params.url.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    params.payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${params.region}/${params.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, params.service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  return {
    host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": params.payloadHash,
    authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/**
 * Zero-dependency S3 / MinIO / R2 / GCS-interop Content-Addressed Storage backend (v0.5).
 * Uses AWS SigV4 over native fetch + local read-through cache with sha256 verification.
 */
export class S3ArtifactRouter implements ArtifactRouter {
  private readonly opts: S3CasOptions;
  private readonly localCache: LocalArtifactRouter;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: S3CasOptions) {
    this.opts = opts;
    this.localCache = new LocalArtifactRouter(opts.cacheDir);
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  }

  private objectUrl(digest: Digest): URL {
    const hex = digest.slice("sha256:".length);
    const prefix = this.opts.prefix ? `${this.opts.prefix.replace(/^\/|\/$/g, "")}/` : "";
    const base = this.opts.endpoint.replace(/\/$/, "");
    return new URL(`${base}/${this.opts.bucket}/${prefix}sha256/${hex.slice(0, 2)}/${hex}`);
  }

  async put(
    name: string,
    content: Buffer | string,
    mediaType = "application/octet-stream",
  ): Promise<ArtifactRef> {
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const digest = sha256Buffer(buf);
    const hex = digest.slice("sha256:".length);
    const url = this.objectUrl(digest);

    const headers = signAwsV4Headers({
      method: "PUT",
      url,
      region: this.opts.region,
      service: "s3",
      accessKeyId: this.opts.accessKeyId,
      secretAccessKey: this.opts.secretAccessKey,
      payloadHash: hex,
    });

    const res = await this.fetchImpl(url.toString(), {
      method: "PUT",
      headers: { ...headers, "content-type": mediaType },
      body: new Uint8Array(buf),
    });
    if (!res.ok) {
      throw new Error(`S3 CAS PUT failed (${res.status}) for ${digest}`);
    }

    // Populate local cache for fast local materialization
    await this.localCache.put(name, buf, mediaType);

    return {
      name,
      digest,
      mediaType,
      casUri: `s3://${this.opts.bucket}/${url.pathname.replace(`/${this.opts.bucket}/`, "")}`,
      sizeBytes: buf.byteLength,
    };
  }

  async putFile(
    name: string,
    filePath: string,
    mediaType = "application/octet-stream",
  ): Promise<ArtifactRef> {
    const buf = await readFile(filePath);
    return this.put(name, buf, mediaType);
  }

  resolveLocalPath(ref: ArtifactRef): string {
    return this.localCache.resolveLocalPath(ref);
  }

  async get(ref: ArtifactRef): Promise<Buffer> {
    try {
      return await this.localCache.get(ref);
    } catch {
      // Cache miss -> fetch from S3 and verify sha256 integrity
    }

    const url = this.objectUrl(ref.digest);
    const emptyHash = createHash("sha256").update("").digest("hex");
    const headers = signAwsV4Headers({
      method: "GET",
      url,
      region: this.opts.region,
      service: "s3",
      accessKeyId: this.opts.accessKeyId,
      secretAccessKey: this.opts.secretAccessKey,
      payloadHash: emptyHash,
    });

    const res = await this.fetchImpl(url.toString(), { method: "GET", headers });
    if (!res.ok) {
      throw new Error(`S3 CAS GET failed (${res.status}) for ${ref.digest}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const actual = sha256Buffer(buf);
    if (actual !== ref.digest) {
      throw new Error(
        `S3 CAS integrity violation for "${ref.name}": expected ${ref.digest}, got ${actual}`,
      );
    }
    await this.localCache.put(ref.name, buf, ref.mediaType);
    return buf;
  }

  async materializeInputs(
    inputs: Record<string, ArtifactRef>,
    destDir: string,
  ): Promise<Record<string, string>> {
    await mkdir(destDir, { recursive: true });
    const paths: Record<string, string> = {};
    for (const [key, ref] of Object.entries(inputs)) {
      await this.get(ref); // ensures blob is cached and verified
      const safeName = key.replace(/[^a-zA-Z0-9._-]/g, "_");
      const targetPath = path.join(destDir, safeName);
      await copyFile(this.localCache.resolveLocalPath(ref), targetPath);
      paths[key] = targetPath;
    }
    return paths;
  }
}
