import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { buildDockerRunArgs, DockerSandboxDriver } from "./index.js";

const execFileAsync = promisify(execFile);

test("buildDockerRunArgs enforces deny-all network, dropped caps, read-only rootfs, and RO/RW factory mounts", () => {
  const args = buildDockerRunArgs({
    containerName: "sbx-test-1",
    image: "node:22-alpine",
    inputDir: "/tmp/in",
    outputDir: "/tmp/out",
    config: {
      driver: "docker",
      image: "oci://node:22-alpine",
      egress: "deny-all",
      cpuLimit: 1.5,
      memoryMb: 512,
    },
    env: { FACTORY_RUN_ID: "run_1" },
    command: ["node", "-e", "console.log('hi')"],
  });

  assert.ok(args.includes("--network"));
  assert.equal(args[args.indexOf("--network") + 1], "none");
  assert.ok(args.includes("--cap-drop"));
  assert.equal(args[args.indexOf("--cap-drop") + 1], "ALL");
  assert.ok(args.includes("--read-only"));
  assert.ok(args.includes("no-new-privileges"));
  assert.ok(args.includes("--user"));
  assert.ok(args.includes("/tmp/in:/factory/in:ro"));
  assert.ok(args.includes("/tmp/out:/factory/out:rw"));
  assert.equal(args[args.indexOf("--cpus") + 1], "1.5");
  assert.equal(args[args.indexOf("--memory") + 1], "512m");
  assert.equal(args[args.length - 4], "node:22-alpine");
});

test("buildDockerRunArgs omits --network none when egress is allowlist", () => {
  const args = buildDockerRunArgs({
    containerName: "sbx-test-2",
    image: "node:22-alpine",
    inputDir: "/tmp/in",
    outputDir: "/tmp/out",
    config: {
      driver: "docker",
      image: "oci://node:22-alpine",
      egress: "allowlist",
    },
  });

  assert.equal(args.includes("--network"), false);
});

test("DockerSandboxDriver runs an isolated --network=none container when Docker daemon is available", async (t) => {
  try {
    const { stdout } = await execFileAsync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      timeout: 3000,
    });
    if (!/^\d+\./.test(stdout.trim())) {
      t.skip("Docker daemon is not running locally; skipping live container execution test");
      return;
    }
  } catch {
    t.skip("Docker daemon is not running locally; skipping live container execution test");
    return;
  }

  const tmp = await mkdtemp(path.join(os.tmpdir(), "open-factory-docker-live-"));
  const inDir = path.join(tmp, "in");
  const outDir = path.join(tmp, "out");
  await (await import("node:fs/promises")).mkdir(inDir, { recursive: true });
  await (await import("node:fs/promises")).mkdir(outDir, { recursive: true });
  await writeFile(path.join(inDir, "task.json"), '{"title":"docker-check"}', "utf8");

  const driver = new DockerSandboxDriver();
  const handle = await driver.create({
    runId: "run_live",
    stepId: "s1",
    iteration: 1,
    config: {
      driver: "docker",
      image: "oci://node:22-alpine",
      egress: "deny-all",
      memoryMb: 256,
    },
  });

  try {
    const res = await driver.exec({
      handle,
      workerRef: "oci://node:22-alpine",
      command: [
        "node",
        "-e",
        "const fs=require('fs'); const t=JSON.parse(fs.readFileSync('/factory/in/task.json','utf8')); fs.writeFileSync('/factory/out/out.txt', 'ok:' + t.title);",
      ],
      inputDir: inDir,
      outputDir: outDir,
      timeoutMs: 30000,
    });
    assert.equal(res.exitCode, 0, `Docker exec failed: stdout=${res.stdout} stderr=${res.stderr}`);
    const out = await readFile(path.join(outDir, "out.txt"), "utf8");
    assert.equal(out, "ok:docker-check");
  } finally {
    await driver.destroy(handle);
    await rm(tmp, { recursive: true, force: true });
  }
});
