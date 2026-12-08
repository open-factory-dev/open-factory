import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildFirecrackerBootConfig,
  buildFirecrackerSnapshotPayload,
  firecrackerApiRequest,
  FirecrackerSandboxDriver,
} from "./index.js";

describe("FirecrackerSandboxDriver", () => {
  it("builds deny-all Firecracker microVM boot configuration", () => {
    const cfg = buildFirecrackerBootConfig({
      kernelImagePath: "/var/lib/open-factory/vmlinux",
      rootfsImagePath: "/var/lib/open-factory/rootfs.ext4",
      vsockPath: "/tmp/vm1/vsock.sock",
      vcpuCount: 4,
      memSizeMib: 2048,
      egressDenyAll: true,
    });

    assert.equal(cfg.machineConfig.vcpu_count, 4);
    assert.equal(cfg.machineConfig.mem_size_mib, 2048);
    assert.ok(cfg.bootSource.boot_args.includes("openfactory.net=none"));
    assert.equal(cfg.rootfsDrive.is_root_device, true);
    assert.equal(cfg.vsock.uds_path, "/tmp/vm1/vsock.sock");
  });

  it("builds Full Firecracker snapshot payload paths", () => {
    const snap = buildFirecrackerSnapshotPayload({ snapshotDir: "/tmp/fc-snap" });
    assert.equal(snap.snapshot_type, "Full");
    assert.equal(snap.snapshot_path, path.join("/tmp/fc-snap", "vmstate.snap"));
    assert.equal(snap.mem_file_path, path.join("/tmp/fc-snap", "mem.snap"));
  });

  it("communicates over a Unix socket API for pause -> snapshot -> resume", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "fc-test-"));
    const apiSocketPath = path.join(tmpDir, "api.sock");
    const apiCalls: Array<{ method: string; url: string; body: string }> = [];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        apiCalls.push({ method: req.method ?? "", url: req.url ?? "", body });
        if (req.url === "/snapshot/create") {
          const parsed = JSON.parse(body) as { snapshot_path: string; mem_file_path: string };
          await writeFile(parsed.snapshot_path, "mock-firecracker-vmstate", "utf8");
          await writeFile(parsed.mem_file_path, "mock-firecracker-mem", "utf8");
        }
        res.statusCode = 204;
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(apiSocketPath, resolve));

    try {
      const ping = await firecrackerApiRequest({
        socketPath: apiSocketPath,
        method: "GET",
        apiPath: "/version",
      });
      assert.equal(ping.status, 204);

      const driver = new FirecrackerSandboxDriver({ stateDir: tmpDir });
      driver.registerExistingVm("fc_warm1", {
        apiSocketPath,
        vsockPath: path.join(tmpDir, "vsock.sock"),
        vmDir: tmpDir,
        guestCid: 3,
      });

      const snapRef = await driver.snapshot({
        id: "fc_warm1",
        driver: "firecracker",
        image: "rootfs.ext4",
        workDir: tmpDir,
      });

      assert.ok(snapRef.digest.startsWith("sha256:"));
      assert.equal(snapRef.sizeBytes, Buffer.byteLength("mock-firecracker-vmstate"));
      assert.equal(
        snapRef.mediaType,
        "application/vnd.open-factory.firecracker-snapshot+json",
      );

      // Verify exact Firecracker API lifecycle: Paused -> /snapshot/create -> Resumed
      const lifecycle = apiCalls.slice(1).map((c) => `${c.method} ${c.url}`);
      assert.deepEqual(lifecycle, ["PATCH /vm", "PUT /snapshot/create", "PATCH /vm"]);
      assert.ok(apiCalls[1]!.body.includes("Paused"));
      assert.ok(apiCalls[3]!.body.includes("Resumed"));

      // Idempotent destroy
      await driver.destroy({
        id: "fc_warm1",
        driver: "firecracker",
        image: "rootfs.ext4",
        workDir: tmpDir,
      });
      await driver.destroy({
        id: "fc_warm1",
        driver: "firecracker",
        image: "rootfs.ext4",
        workDir: tmpDir,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("reports clear platform error when create() is invoked on non-Linux hosts", async () => {
    if (process.platform === "linux") return;
    const driver = new FirecrackerSandboxDriver();
    await assert.rejects(
      () =>
        driver.create({
          runId: "run_1",
          stepId: "step_1",
          iteration: 1,
          config: {
            driver: "firecracker",
            image: "rootfs.ext4",
            egress: "deny-all",
            env: {},
          },
        }),
      /Firecracker microVMs require Linux/,
    );
  });
});
