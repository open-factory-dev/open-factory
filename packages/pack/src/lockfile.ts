import { createHash } from "node:crypto";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CanonicalIRSchema,
  FactoryLockSchema,
  type CanonicalIR,
  type Digest,
  type FactoryLock,
  type FactoryLockEntry,
  type FactoryManifest,
  type GateManifest,
} from "@open-factory/spec";

const INLINE_DIGEST_RE = /@(sha256:[a-f0-9]{64})$/;

export function extractInlineDigest(ref: string): Digest | undefined {
  const match = INLINE_DIGEST_RE.exec(ref);
  return match ? (match[1] as Digest) : undefined;
}

async function hashPathRecursive(targetPath: string): Promise<Digest> {
  const info = await stat(targetPath);
  const hash = createHash("sha256");

  if (info.isFile()) {
    hash.update(await readFile(targetPath));
    return `sha256:${hash.digest("hex")}` as Digest;
  }

  if (info.isDirectory()) {
    const walk = async (dir: string, relBase: string): Promise<void> => {
      const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const entry of entries) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        const full = path.join(dir, entry.name);
        const rel = path.join(relBase, entry.name);
        if (entry.isDirectory()) {
          await walk(full, rel);
        } else if (entry.isFile()) {
          hash.update(`file:${rel}\0`);
          hash.update(await readFile(full));
          hash.update("\0");
        }
      }
    };
    await walk(targetPath, "");
    return `sha256:${hash.digest("hex")}` as Digest;
  }

  throw new Error(`Unsupported path type for digest hashing: ${targetPath}`);
}

export function collectLockableRefs(factory: FactoryManifest): Record<string, string> {
  const refs: Record<string, string> = {};

  if (factory.config.extends) {
    refs["pack:extends"] = factory.config.extends;
  }
  if (factory.config.blueprint) {
    refs["blueprint"] = factory.config.blueprint;
  }
  for (const [name, sbx] of Object.entries(factory.config.sandboxes)) {
    refs[`sandbox:${name}`] = sbx.image;
  }
  for (const plugin of factory.config.plugins ?? []) {
    if (plugin.uses) {
      refs[`plugin:${plugin.name}`] = plugin.uses;
    }
  }
  for (const step of factory.config.workflow.steps) {
    if (step.kind === "work") {
      refs[`worker:${step.id}`] = step.worker;
    } else if (step.kind === "verify") {
      refs[`holdout:${step.id}`] = step.holdoutSuite;
    } else if (step.kind === "approve") {
      refs[`worker:${step.id}`] = step.worker;
    } else if (step.kind === "factory") {
      refs[`factory:${step.id}`] = step.uses;
    }
  }
  return refs;
}

export interface LockResolveOptions {
  baseDir?: string;
  resolveRemoteDigest?: (ref: string) => Promise<Digest>;
}

export async function resolveRefDigest(
  ref: string,
  opts: LockResolveOptions = {},
): Promise<Digest> {
  const inline = extractInlineDigest(ref);
  if (inline) return inline;

  const isLocal =
    ref.startsWith("./") ||
    ref.startsWith("../") ||
    ref.startsWith("/") ||
    ref.startsWith("file://");

  if (isLocal) {
    const cleanPath = ref.startsWith("file://") ? ref.slice("file://".length) : ref;
    const resolved = path.resolve(opts.baseDir ?? process.cwd(), cleanPath);
    return hashPathRecursive(resolved);
  }

  if (opts.resolveRemoteDigest) {
    return opts.resolveRemoteDigest(ref);
  }

  // Deterministic offline fallback digest for unpinned tag refs when no remote resolver is attached
  const hash = createHash("sha256").update(`ref:${ref}`).digest("hex");
  return `sha256:${hash}` as Digest;
}

export async function generateLockfile(
  factory: FactoryManifest,
  opts: LockResolveOptions = {},
): Promise<FactoryLock> {
  const refs = collectLockableRefs(factory);
  const entries: Record<string, FactoryLockEntry> = {};
  const now = new Date().toISOString();

  for (const [key, ref] of Object.entries(refs)) {
    const digest = await resolveRefDigest(ref, opts);
    entries[key] = {
      ref,
      digest,
      resolvedAt: now,
    };
  }

  return FactoryLockSchema.parse({
    version: 1,
    factoryName: factory.metadata.name,
    entries,
  });
}

export async function verifyLockfile(
  factory: FactoryManifest,
  lock: FactoryLock,
  opts: LockResolveOptions = {},
): Promise<{ ok: boolean; errors: string[] }> {
  const errors: string[] = [];
  if (lock.factoryName !== factory.metadata.name) {
    errors.push(
      `Lockfile factoryName "${lock.factoryName}" does not match manifest "${factory.metadata.name}"`,
    );
  }

  const refs = collectLockableRefs(factory);
  for (const [key, ref] of Object.entries(refs)) {
    const entry = lock.entries[key];
    if (!entry) {
      errors.push(`Missing lock entry for "${key}" (${ref}). Run 'factory lock' to update.`);
      continue;
    }
    if (entry.ref !== ref) {
      errors.push(
        `Lock entry "${key}" ref mismatch: lock has "${entry.ref}", manifest has "${ref}"`,
      );
      continue;
    }
    const inline = extractInlineDigest(ref);
    if (inline && inline !== entry.digest) {
      errors.push(`Lock entry "${key}" digest mismatch: inline ${inline} != lock ${entry.digest}`);
      continue;
    }
    if (ref.startsWith("./") || ref.startsWith("../") || ref.startsWith("file://")) {
      const actual = await resolveRefDigest(ref, opts);
      if (actual !== entry.digest) {
        errors.push(
          `Local content changed for "${key}" (${ref}): lock has ${entry.digest}, disk has ${actual}`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export async function readLockfile(filePath: string): Promise<FactoryLock> {
  const raw = JSON.parse(await readFile(filePath, "utf8"));
  return FactoryLockSchema.parse(raw);
}

export async function writeLockfile(filePath: string, lock: FactoryLock): Promise<void> {
  const validated = FactoryLockSchema.parse(lock);
  await writeFile(filePath, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
}

export function validateWorkflowGraph(factory: FactoryManifest): string[] {
  const errors: string[] = [];

  for (const [sbxName, sbx] of Object.entries(factory.config.sandboxes)) {
    if (sbx.egressAllowlist && sbx.egressAllowlist.length > 0) {
      errors.push(
        `Sandbox "${sbxName}" defines egressAllowlist, which is not enforced yet. Use egress: deny-all or remove egressAllowlist.`,
      );
    }
  }

  if (factory.config.workflow.steps.length === 0) {
    errors.push("Workflow must define at least one step (directly or via extends)");
    return errors;
  }
  const stepIndex = new Map<string, number>();

  factory.config.workflow.steps.forEach((step, idx) => {
    if (stepIndex.has(step.id)) {
      errors.push(`Duplicate workflow step id: "${step.id}"`);
    }
    stepIndex.set(step.id, idx);

    if (step.kind === "work") {
      if (!factory.config.sandboxes[step.sandbox]) {
        errors.push(
          `Work step "${step.id}" references unknown sandbox "${step.sandbox}"`,
        );
      }
    }

    if (step.kind === "verify" && step.onFailure) {
      const targetIdx = stepIndex.get(step.onFailure.loopTo);
      if (targetIdx === undefined) {
        errors.push(
          `Verify step "${step.id}" loops to unknown or later step "${step.onFailure.loopTo}"`,
        );
      } else if (targetIdx >= idx) {
        errors.push(
          `Verify step "${step.id}" must loop to an earlier step ("${step.onFailure.loopTo}")`,
        );
      }
    }

    if (step.kind === "approve" && step.onReject) {
      const targetIdx = stepIndex.get(step.onReject.loopTo);
      if (targetIdx === undefined) {
        errors.push(
          `Approve step "${step.id}" onReject loops to unknown or later step "${step.onReject.loopTo}"`,
        );
      } else if (targetIdx >= idx) {
        errors.push(
          `Approve step "${step.id}" onReject must loop to an earlier step ("${step.onReject.loopTo}")`,
        );
      }
    }
  });

  return errors;
}

export function compileToCanonicalIR(
  factory: FactoryManifest,
  gates: GateManifest[] = [],
  lock?: FactoryLock,
): CanonicalIR {
  const graphErrors = validateWorkflowGraph(factory);
  if (graphErrors.length > 0) {
    throw new Error(`Invalid workflow graph:\n- ${graphErrors.join("\n- ")}`);
  }

  const pinnedDigests: Record<string, Digest> = {};
  if (lock) {
    for (const [key, entry] of Object.entries(lock.entries)) {
      pinnedDigests[key] = entry.digest;
    }
  }

  return CanonicalIRSchema.parse({
    irVersion: "v1alpha1",
    factory,
    gates,
    pinnedDigests,
  });
}
