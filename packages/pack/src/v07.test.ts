import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  isForbiddenPackPath,
  loadPluginManifest,
  pullOciPack,
  pullOciPlugin,
  pushOciPack,
  pushOciPlugin,
} from "./index.js";

function startMockOciRegistry() {
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<string, Buffer>();
  const uploads = new Map<string, Buffer>();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);

    if (req.method === "HEAD" && url.pathname.includes("/blobs/")) {
      const digest = url.pathname.split("/blobs/")[1]!;
      res.writeHead(blobs.has(digest) ? 200 : 404);
      res.end();
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/blobs/uploads/")) {
      const id = `up_${uploads.size + 1}`;
      uploads.set(id, Buffer.alloc(0));
      res.writeHead(202, { Location: `/v2/uploads/${id}` });
      res.end();
      return;
    }
    if (req.method === "PUT" && url.pathname.startsWith("/v2/uploads/")) {
      const digest = url.searchParams.get("digest")!;
      blobs.set(digest, body);
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname.includes("/blobs/")) {
      const digest = url.pathname.split("/blobs/")[1]!;
      const data = blobs.get(digest);
      if (!data) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(data);
      return;
    }
    if (req.method === "PUT" && url.pathname.includes("/manifests/")) {
      manifests.set(url.pathname, body);
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname.includes("/manifests/")) {
      const data = manifests.get(url.pathname);
      if (!data) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/vnd.oci.image.manifest.v1+json" });
      res.end(data);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise<{ port: number; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      resolve({
        port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe("v0.7 Complete OCI Factory Packs & OCI Plugin Packs", () => {
  it("excludes secrets (.env, *.key, .factory/) while round-tripping prompts/, holdout/, gates/, .env.example, and executable plugins/", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-v07-pack-"));
    const srcDir = path.join(tmpDir, "src-factory");
    const pullDir = path.join(tmpDir, "pulled-factory");
    const registry = await startMockOciRegistry();

    try {
      await mkdir(path.join(srcDir, "gates"), { recursive: true });
      await mkdir(path.join(srcDir, "prompts"), { recursive: true });
      await mkdir(path.join(srcDir, "holdout"), { recursive: true });
      await mkdir(path.join(srcDir, "plugins"), { recursive: true });
      await mkdir(path.join(srcDir, ".factory"), { recursive: true });

      await writeFile(path.join(srcDir, "factory.yaml"), "apiVersion: factory.oss/v1alpha1\nkind: Factory\n", "utf8");
      await writeFile(path.join(srcDir, "gates/release.yaml"), "kind: Gate\n", "utf8");
      await writeFile(path.join(srcDir, "prompts/spec.md"), "# Spec Prompt\nWrite clear spec.\n", "utf8");
      await writeFile(path.join(srcDir, "holdout/holdout.json"), '{"command":["node","--test"]}\n', "utf8");
      await writeFile(path.join(srcDir, ".env.example"), "SLACK_BOT_TOKEN=\n", "utf8");
      await writeFile(path.join(srcDir, "plugins/tool.sh"), "#!/bin/sh\necho ok\n", "utf8");
      await chmod(path.join(srcDir, "plugins/tool.sh"), 0o755);

      // Forbidden secret / runtime files that must NEVER be packed
      await writeFile(path.join(srcDir, ".env"), "SLACK_BOT_TOKEN=xoxb-super-secret\n", "utf8");
      await writeFile(path.join(srcDir, ".env.local"), "SECRET=123\n", "utf8");
      await writeFile(path.join(srcDir, "prompts/private.key"), "PRIVATE KEY", "utf8");
      await writeFile(path.join(srcDir, ".factory/control-plane.db"), "sqlite", "utf8");

      assert.equal(isForbiddenPackPath(".env"), true);
      assert.equal(isForbiddenPackPath(".env.example"), false);
      assert.equal(isForbiddenPackPath("prompts/private.key"), true);

      const ociRef = `oci+http://127.0.0.1:${registry.port}/org/complete-factory:v1`;
      const pushed = await pushOciPack(path.join(srcDir, "factory.yaml"), ociRef);
      assert.equal(pushed.layerCount, 6);

      const pulled = await pullOciPack(ociRef, pullDir);
      assert.equal(existsSync(path.join(pullDir, "factory.yaml")), true);
      assert.equal(existsSync(path.join(pullDir, "gates/release.yaml")), true);
      assert.equal(existsSync(path.join(pullDir, "prompts/spec.md")), true);
      assert.equal(existsSync(path.join(pullDir, "holdout/holdout.json")), true);
      assert.equal(existsSync(path.join(pullDir, ".env.example")), true);
      assert.equal(existsSync(path.join(pullDir, "plugins/tool.sh")), true);

      // Executable bit preserved
      const toolStat = await stat(path.join(pullDir, "plugins/tool.sh"));
      assert.ok((toolStat.mode & 0o111) !== 0);

      // Forbidden files absent
      assert.equal(existsSync(path.join(pullDir, ".env")), false);
      assert.equal(existsSync(path.join(pullDir, ".env.local")), false);
      assert.equal(existsSync(path.join(pullDir, "prompts/private.key")), false);
      assert.equal(existsSync(path.join(pullDir, ".factory")), false);
      assert.equal(
        await readFile(path.join(pullDir, "prompts/spec.md"), "utf8"),
        "# Spec Prompt\nWrite clear spec.\n",
      );
      assert.equal(pulled.extractedFiles.length, 6);
    } finally {
      await registry.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("pushes and pulls a standalone OCI Plugin Pack with plugin.yaml manifest", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "of-v07-plugin-"));
    const pluginSrc = path.join(tmpDir, "src-plugin");
    const pluginDest = path.join(tmpDir, "pulled-plugin");
    const registry = await startMockOciRegistry();

    try {
      await mkdir(pluginSrc, { recursive: true });
      await writeFile(
        path.join(pluginSrc, "plugin.yaml"),
        `apiVersion: factory.oss/v1alpha1
kind: Plugin
metadata:
  name: my-channel
  version: 1.0.0
  description: Demo OCI channel plugin
spec:
  kind: channel
  entrypoint: ["node", "./index.mjs"]
  requiredEnv:
    - MY_CHANNEL_TOKEN
`,
        "utf8",
      );
      await writeFile(path.join(pluginSrc, "index.mjs"), "console.log('ok');\n", "utf8");
      await writeFile(path.join(pluginSrc, ".env"), "MY_CHANNEL_TOKEN=secret\n", "utf8");

      const ref = `oci+http://127.0.0.1:${registry.port}/org/my-channel:v1`;
      const pushed = await pushOciPlugin(pluginSrc, ref);
      assert.equal(pushed.layerCount, 2);

      const pulled = await pullOciPlugin(ref, pluginDest);
      const manifest = await loadPluginManifest(pulled.pluginManifestPath);
      assert.equal(manifest.metadata.name, "my-channel");
      assert.equal(manifest.spec.kind, "channel");
      assert.deepEqual(manifest.spec.requiredEnv, ["MY_CHANNEL_TOKEN"]);
      assert.equal(existsSync(path.join(pluginDest, ".env")), false);
    } finally {
      await registry.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
