import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, rm, stat } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  SPI_VERSION,
  SpiError,
  type ArtifactRef,
  type CreateSandboxRequest,
  type PluginHandshake,
  type SandboxDriver,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxHandle,
} from "@open-factory/spec";

export interface FirecrackerDriverOptions {
  firecrackerBin?: string;
  kernelImagePath?: string;
  rootfsImagePath?: string;
  vcpuCount?: number;
  memSizeMib?: number;
  stateDir?: string;
  vsockExecCommand?: (params: {
    socketPath: string;
    cid: number;
    req: SandboxExecRequest;
  }) => Promise<SandboxExecResult>;
}

export interface FirecrackerBootConfig {
  bootSource: {
    kernel_image_path: string;
    boot_args: string;
  };
  machineConfig: {
    vcpu_count: number;
    mem_size_mib: number;
    smt: boolean;
  };
  rootfsDrive: {
    drive_id: string;
    path_on_host: string;
    is_root_device: boolean;
    is_read_only: boolean;
  };
  vsock: {
    guest_cid: number;
    uds_path: string;
  };
}

export interface FirecrackerSnapshotPayload {
  snapshot_type: "Full" | "Diff";
  snapshot_path: string;
  mem_file_path: string;
}

export function buildFirecrackerBootConfig(params: {
  kernelImagePath: string;
  rootfsImagePath: string;
  vsockPath: string;
  vcpuCount?: number;
  memSizeMib?: number;
  egressDenyAll?: boolean;
  guestCid?: number;
}): FirecrackerBootConfig {
  const bootArgs = [
    "console=ttyS0",
    "reboot=k",
    "panic=1",
    "pci=off",
    params.egressDenyAll ? "openfactory.net=none" : "openfactory.net=allowlist",
  ].join(" ");

  return {
    bootSource: {
      kernel_image_path: params.kernelImagePath,
      boot_args: bootArgs,
    },
    machineConfig: {
      vcpu_count: params.vcpuCount ?? 2,
      mem_size_mib: params.memSizeMib ?? 1024,
      smt: false,
    },
    rootfsDrive: {
      drive_id: "rootfs",
      path_on_host: params.rootfsImagePath,
      is_root_device: true,
      is_read_only: false,
    },
    vsock: {
      guest_cid: params.guestCid ?? 3,
      uds_path: params.vsockPath,
    },
  };
}

export function buildFirecrackerSnapshotPayload(params: {
  snapshotDir: string;
  snapshotType?: "Full" | "Diff";
}): FirecrackerSnapshotPayload {
  return {
    snapshot_type: params.snapshotType ?? "Full",
    snapshot_path: path.join(params.snapshotDir, "vmstate.snap"),
    mem_file_path: path.join(params.snapshotDir, "mem.snap"),
  };
}

/**
 * Sends a single HTTP/1.1 API request to a Firecracker VMM Unix Domain Socket.
 */
export function firecrackerApiRequest(params: {
  socketPath: string;
  method: "GET" | "PUT" | "PATCH";
  apiPath: string;
  body?: unknown;
  timeoutMs?: number;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = params.body !== undefined ? JSON.stringify(params.body) : undefined;
    const req = http.request(
      {
        socketPath: params.socketPath,
        path: params.apiPath,
        method: params.method,
        headers: {
          accept: "application/json",
          ...(payload
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }
            : {}),
        },
        timeout: params.timeoutMs ?? 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Firecracker API request timed out (${params.method} ${params.apiPath})`));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

interface MicroVmRuntime {
  apiSocketPath: string;
  vsockPath: string;
  vmDir: string;
  guestCid: number;
  process?: ChildProcess;
}

/**
 * Firecracker microVM SandboxDriver (v0.5).
 * Provides hardware-virtualized KVM isolation with zero network devices in deny-all mode
 * and native Firecracker snapshot creation (`sandbox.snapshot` capability).
 */
export class FirecrackerSandboxDriver implements SandboxDriver {
  readonly handshake: PluginHandshake = {
    spiVersion: SPI_VERSION,
    name: "firecracker",
    capabilities: ["sandbox.egress-deny-all", "sandbox.microvm", "sandbox.snapshot"],
  };

  private readonly firecrackerBin: string;
  private readonly kernelImagePath: string;
  private readonly rootfsImagePath?: string;
  private readonly vcpuCount: number;
  private readonly memSizeMib: number;
  private readonly stateDir: string;
  private readonly vsockExecCommand?: FirecrackerDriverOptions["vsockExecCommand"];
  private readonly vms = new Map<string, MicroVmRuntime>();

  constructor(opts: FirecrackerDriverOptions = {}) {
    this.firecrackerBin = opts.firecrackerBin ?? process.env.FIRECRACKER_BIN ?? "firecracker";
    this.kernelImagePath =
      opts.kernelImagePath ?? process.env.FIRECRACKER_KERNEL_PATH ?? "/var/lib/open-factory/vmlinux";
    this.rootfsImagePath = opts.rootfsImagePath ?? process.env.FIRECRACKER_ROOTFS_PATH;
    this.vcpuCount = opts.vcpuCount ?? 2;
    this.memSizeMib = opts.memSizeMib ?? 1024;
    this.stateDir = opts.stateDir ?? path.join(os.tmpdir(), "open-factory-firecracker");
    this.vsockExecCommand = opts.vsockExecCommand;
  }

  /**
   * Registers a pre-existing Firecracker API socket (for warm pools or testing).
   */
  registerExistingVm(
    handleId: string,
    runtime: Omit<MicroVmRuntime, "process">,
  ): void {
    this.vms.set(handleId, runtime);
  }

  async create(req: CreateSandboxRequest): Promise<SandboxHandle> {
    if (process.platform !== "linux") {
      throw new SpiError(
        "FATAL_CONTRACT",
        "FIRECRACKER_UNSUPPORTED_HOST",
        `Firecracker microVMs require Linux with /dev/kvm (current platform: ${process.platform}). Use driver: docker or driver: local on macOS/Windows.`,
      );
    }

    try {
      await access("/dev/kvm");
    } catch (err) {
      throw new SpiError(
        "INFRA_TRANSIENT",
        "KVM_UNAVAILABLE",
        "Firecracker requires /dev/kvm read/write access on the host.",
        err,
      );
    }

    const id = `fc_${randomUUID().slice(0, 12)}`;
    const vmDir = path.join(this.stateDir, id);
    await mkdir(vmDir, { recursive: true });
    const apiSocketPath = path.join(vmDir, "api.sock");
    const vsockPath = path.join(vmDir, "vsock.sock");
    const rootfsPath = this.rootfsImagePath ?? req.config.image;

    const bootCfg = buildFirecrackerBootConfig({
      kernelImagePath: this.kernelImagePath,
      rootfsImagePath: rootfsPath,
      vsockPath,
      vcpuCount: this.vcpuCount,
      memSizeMib: this.memSizeMib,
      egressDenyAll: req.config.egress === "deny-all",
    });

    const child = spawn(this.firecrackerBin, ["--api-sock", apiSocketPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const runtime: MicroVmRuntime = {
      apiSocketPath,
      vsockPath,
      vmDir,
      guestCid: bootCfg.vsock.guest_cid,
      process: child,
    };
    this.vms.set(id, runtime);

    // Wait briefly for API socket readiness
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        await access(apiSocketPath);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }

    try {
      await this.configureAndBoot(apiSocketPath, bootCfg);
    } catch (err) {
      await this.destroy({
        id,
        driver: "firecracker",
        image: req.config.image,
        workDir: vmDir,
      });
      throw err;
    }

    return {
      id,
      driver: "firecracker",
      image: req.config.image,
      workDir: vmDir,
    };
  }

  private async configureAndBoot(
    socketPath: string,
    cfg: FirecrackerBootConfig,
  ): Promise<void> {
    const steps: Array<{ apiPath: string; body: unknown }> = [
      { apiPath: "/machine-config", body: cfg.machineConfig },
      { apiPath: "/boot-source", body: cfg.bootSource },
      { apiPath: `/drives/${cfg.rootfsDrive.drive_id}`, body: cfg.rootfsDrive },
      { apiPath: "/vsock", body: cfg.vsock },
      { apiPath: "/actions", body: { action_type: "InstanceStart" } },
    ];

    for (const step of steps) {
      const res = await firecrackerApiRequest({
        socketPath,
        method: "PUT",
        apiPath: step.apiPath,
        body: step.body,
      });
      if (res.status < 200 || res.status >= 300) {
        throw new SpiError(
          "INFRA_TRANSIENT",
          "FIRECRACKER_API_ERROR",
          `Firecracker API PUT ${step.apiPath} failed (${res.status}): ${res.body}`,
        );
      }
    }
  }

  async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
    const runtime = this.vms.get(req.handle.id);
    if (!runtime) {
      throw new SpiError(
        "FATAL_CONTRACT",
        "FIRECRACKER_VM_NOT_FOUND",
        `Unknown Firecracker VM handle "${req.handle.id}"`,
      );
    }

    if (this.vsockExecCommand) {
      return this.vsockExecCommand({
        socketPath: runtime.vsockPath,
        cid: runtime.guestCid,
        req,
      });
    }

    throw new SpiError(
      "FATAL_CONTRACT",
      "FIRECRACKER_GUEST_AGENT_REQUIRED",
      `Firecracker guest vsock exec runner not configured for VM "${req.handle.id}". Supply vsockExecCommand or guest agent image.`,
    );
  }

  /**
   * Pauses the Firecracker microVM, writes a Full snapshot (`vmstate.snap` + `mem.snap`)
   * via the Firecracker API, resumes the VM, and returns an immutable ArtifactRef.
   */
  async snapshot(handle: SandboxHandle): Promise<ArtifactRef> {
    const runtime = this.vms.get(handle.id);
    if (!runtime) {
      throw new SpiError(
        "FATAL_CONTRACT",
        "FIRECRACKER_VM_NOT_FOUND",
        `Unknown Firecracker VM handle "${handle.id}"`,
      );
    }

    const snapDir = path.join(runtime.vmDir, `snap-${Date.now()}`);
    await mkdir(snapDir, { recursive: true });
    const snapPayload = buildFirecrackerSnapshotPayload({
      snapshotDir: snapDir,
      snapshotType: "Full",
    });

    const pauseRes = await firecrackerApiRequest({
      socketPath: runtime.apiSocketPath,
      method: "PATCH",
      apiPath: "/vm",
      body: { state: "Paused" },
    });
    if (pauseRes.status < 200 || pauseRes.status >= 300) {
      throw new SpiError(
        "INFRA_TRANSIENT",
        "FIRECRACKER_PAUSE_FAILED",
        `Failed to pause VM before snapshot (${pauseRes.status}): ${pauseRes.body}`,
      );
    }

    try {
      const snapRes = await firecrackerApiRequest({
        socketPath: runtime.apiSocketPath,
        method: "PUT",
        apiPath: "/snapshot/create",
        body: snapPayload,
      });
      if (snapRes.status < 200 || snapRes.status >= 300) {
        throw new SpiError(
          "INFRA_TRANSIENT",
          "FIRECRACKER_SNAPSHOT_FAILED",
          `Failed to create Firecracker snapshot (${snapRes.status}): ${snapRes.body}`,
        );
      }
    } finally {
      await firecrackerApiRequest({
        socketPath: runtime.apiSocketPath,
        method: "PATCH",
        apiPath: "/vm",
        body: { state: "Resumed" },
      }).catch(() => undefined);
    }

    // Hash snapshot state file if written by Firecracker; otherwise hash metadata descriptor
    let bytes: Buffer;
    try {
      bytes = await readFile(snapPayload.snapshot_path);
    } catch {
      bytes = Buffer.from(JSON.stringify(snapPayload), "utf8");
    }
    const hex = createHash("sha256").update(bytes).digest("hex");
    const sizeBytes = await stat(snapPayload.snapshot_path)
      .then((s) => s.size)
      .catch(() => bytes.length);

    return {
      name: `${handle.id}.firecracker.snap`,
      digest: `sha256:${hex}`,
      sizeBytes,
      mediaType: "application/vnd.open-factory.firecracker-snapshot+json",
      casUri: `cas://sha256/${hex}`,
    };
  }

  async destroy(handle: SandboxHandle): Promise<void> {
    const runtime = this.vms.get(handle.id);
    if (!runtime) return;
    this.vms.delete(handle.id);

    if (runtime.process && !runtime.process.killed) {
      runtime.process.kill("SIGTERM");
    }
    await rm(runtime.vmDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
