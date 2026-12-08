import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, copyFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ArtifactRef, Digest } from "@open-factory/spec";

export function sha256Buffer(data: Buffer): Digest {
  return `sha256:${createHash("sha256").update(data).digest("hex")}` as Digest;
}

export class LocalArtifactRouter {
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
      // Verify integrity before copying into Sandbox / Verifier input mount
      await this.get(ref);
      await copyFile(this.resolveLocalPath(ref), targetPath);
      paths[key] = targetPath;
    }

    return paths;
  }
}
