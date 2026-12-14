import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildOciPackFromFile,
  pullOciPack,
  pushOciPack,
  resolveFactoryWithInheritance,
  sha256Digest,
  writeOciPackLayout,
} from "./index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");

test("resolveFactoryWithInheritance inherits steps, mandatory gates, and enforces stricter base budget", async () => {
  const childPath = path.join(repoRoot, "examples", "inherited-service-factory", "factory.yaml");
  const resolved = await resolveFactoryWithInheritance(childPath);

  assert.equal(resolved.factory.metadata.name, "billing-service-factory");
  assert.equal(resolved.factory.metadata.labels.compliance, "pci-dss");
  assert.equal(resolved.factory.metadata.labels.service, "billing");
  assert.equal(resolved.inheritanceChain.length, 2);

  // Inherited workflow steps + stricter $2.00 base budget cap (child asked for $25.00)
  assert.deepEqual(
    resolved.factory.config.workflow.steps.map((s) => s.id),
    ["implement", "build-and-scan", "grade-holdout"],
  );
  assert.equal(resolved.factory.config.workflow.budget?.maxCostUsd, 2.0);

  // Mandatory org gate retained on publisher and in gates array
  assert.ok(resolved.gates.some((g) => g.metadata.name === "org-slsa-provenance"));
  const pub = resolved.factory.config.publishers.find((p) => p.name === "github-pr");
  assert.ok(pub?.requireGates.includes("org-slsa-provenance"));
});

test("resolveFactoryWithInheritance detects circular extends", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "open-factory-cycle-"));
  try {
    await writeFile(
      path.join(dir, "a.yaml"),
      `apiVersion: factory.oss/v1alpha1
kind: Factory
metadata: { name: a }
config: { extends: ./b.yaml }
`,
    );
    await writeFile(
      path.join(dir, "b.yaml"),
      `apiVersion: factory.oss/v1alpha1
kind: Factory
metadata: { name: b }
config: { extends: ./a.yaml }
`,
    );

    await assert.rejects(
      () => resolveFactoryWithInheritance(path.join(dir, "a.yaml")),
      /Circular factory pack inheritance/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pushOciPack and pullOciPack round-trip over OCI Distribution v1.1 and detect tampered blobs", async () => {
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<string, { body: Buffer; digest: string }>();
  let corruptNextBlob = false;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? "GET").toUpperCase();

    // Blob HEAD/GET
    const blobMatch = /^\/v2\/.+\/blobs\/(sha256:[a-f0-9]{64})$/.exec(url.pathname);
    if (blobMatch) {
      const digest = blobMatch[1]!;
      if (method === "HEAD") {
        return new Response(null, { status: blobs.has(digest) ? 200 : 404 });
      }
      if (method === "GET") {
        const buf = blobs.get(digest);
        if (!buf) return new Response("not found", { status: 404 });
        const payload = corruptNextBlob ? Buffer.from("corrupted-bytes") : buf;
        corruptNextBlob = false;
        return new Response(new Uint8Array(payload), { status: 200 });
      }
    }

    // Blob upload init
    if (method === "POST" && url.pathname.endsWith("/blobs/uploads/")) {
      return new Response(null, {
        status: 202,
        headers: { Location: `${url.pathname}upload-1` },
      });
    }

    // Blob upload PUT
    if (method === "PUT" && url.pathname.includes("/blobs/uploads/")) {
      const digest = url.searchParams.get("digest")!;
      const body = Buffer.from(init?.body as Uint8Array);
      blobs.set(digest, body);
      return new Response(null, { status: 201, headers: { "Docker-Content-Digest": digest } });
    }

    // Manifest PUT/GET
    const manMatch = /^\/v2\/.+\/manifests\/(.+)$/.exec(url.pathname);
    if (manMatch) {
      const ref = manMatch[1]!;
      if (method === "PUT") {
        const body = Buffer.from(init?.body as Uint8Array);
        const digest = sha256Digest(body);
        manifests.set(ref, { body, digest });
        manifests.set(digest, { body, digest });
        return new Response(null, { status: 201, headers: { "Docker-Content-Digest": digest } });
      }
      if (method === "GET") {
        const rec = manifests.get(ref);
        if (!rec) return new Response("not found", { status: 404 });
        return new Response(new Uint8Array(rec.body), {
          status: 200,
          headers: { "Docker-Content-Digest": rec.digest },
        });
      }
    }

    return new Response("unexpected route", { status: 404 });
  }) as typeof fetch;

  const tmp = await mkdtemp(path.join(os.tmpdir(), "open-factory-oci-test-"));
  try {
    const srcFactory = path.join(repoRoot, "examples", "cve-maintenance-pack", "factory.yaml");
    const built = await buildOciPackFromFile(srcFactory, "1.0.0");
    await writeOciPackLayout(built, path.join(tmp, "layout"));

    const pushed = await pushOciPack(srcFactory, "oci://localhost:5000/my-org/cve-pack:v1.0");
    assert.equal(pushed.layerCount, 3); // factory.yaml + gates/org-slsa-provenance.yaml + holdout/verify.mjs

    const pulledDir = path.join(tmp, "pulled");
    const pulled = await pullOciPack("oci://localhost:5000/my-org/cve-pack:v1.0", pulledDir);
    assert.equal(pulled.digest, pushed.digest);
    assert.deepEqual(pulled.extractedFiles, [
      "factory.yaml",
      "gates/org-slsa-provenance.yaml",
      "holdout/verify.mjs",
    ]);
    const yaml = await readFile(pulled.factoryPath, "utf8");
    assert.match(yaml, /cve-maintenance-factory/);

    // Tamper with a layer blob -> pull must fail closed
    corruptNextBlob = true;
    await assert.rejects(
      () => pullOciPack("oci://localhost:5000/my-org/cve-pack:v1.0", path.join(tmp, "pulled-bad")),
      /OCI layer integrity violation/,
    );
  } finally {
    globalThis.fetch = originalFetch;
    await rm(tmp, { recursive: true, force: true });
  }
});
