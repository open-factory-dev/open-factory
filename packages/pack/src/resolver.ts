import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { FactoryManifest, GateManifest } from "@open-factory/spec";
import { loadFactoryFile, loadGatesFromDir } from "./loader.js";
import { mergeFactoryManifests, mergeGates } from "./merge.js";
import { pullOciPack } from "./oci.js";

export interface ResolvePackOptions {
  gatesDir?: string;
  cacheDir?: string;
  authToken?: string;
}

export interface ResolvedFactoryBundle {
  factory: FactoryManifest;
  gates: GateManifest[];
  inheritanceChain: string[];
}

async function resolveLocalTarget(ref: string, fromDir: string): Promise<string> {
  const stripped = ref.startsWith("file://") ? ref.slice("file://".length) : ref;
  const resolved = path.resolve(fromDir, stripped);
  const info = await stat(resolved);
  return info.isDirectory() ? path.join(resolved, "factory.yaml") : resolved;
}

/**
 * Recursively resolves `config.extends` (local files/directories or `oci://` Factory Packs),
 * performing policy-safe merges so child repos inherit base workflows, stricter budgets,
 * and mandatory org Gates that cannot be removed downstream.
 */
export async function resolveFactoryWithInheritance(
  factoryFilePath: string,
  opts: ResolvePackOptions = {},
  visited = new Set<string>(),
): Promise<ResolvedFactoryBundle> {
  const absPath = path.resolve(factoryFilePath);
  if (visited.has(absPath)) {
    throw new Error(`Circular factory pack inheritance detected at "${absPath}"`);
  }
  visited.add(absPath);

  const localDir = path.dirname(absPath);
  const localFactory = await loadFactoryFile(absPath);
  const localGatesDir = opts.gatesDir ?? path.join(localDir, "gates");
  const localGates = await loadGatesFromDir(localGatesDir);

  if (!localFactory.config.extends) {
    return {
      factory: localFactory,
      gates: localGates,
      inheritanceChain: [absPath],
    };
  }

  const extendsRef = localFactory.config.extends;
  let parentFactoryPath: string;

  if (extendsRef.startsWith("oci://") || extendsRef.startsWith("oci+http://")) {
    const cacheRoot = opts.cacheDir ?? path.join(process.cwd(), ".factory", "packs");
    const key = createHash("sha256").update(extendsRef).digest("hex").slice(0, 16);
    const destDir = path.join(cacheRoot, key);
    const cachedFactory = path.join(destDir, "factory.yaml");
    if (existsSync(cachedFactory)) {
      parentFactoryPath = cachedFactory;
    } else {
      const pulled = await pullOciPack(extendsRef, destDir, opts.authToken);
      parentFactoryPath = pulled.factoryPath;
    }
  } else {
    parentFactoryPath = await resolveLocalTarget(extendsRef, localDir);
  }

  const parent = await resolveFactoryWithInheritance(
    parentFactoryPath,
    {
      cacheDir: opts.cacheDir,
      authToken: opts.authToken,
    },
    visited,
  );

  // Rewrite relative local worker/holdout paths inherited from parent so they remain valid
  // relative to the leaf factory's directory.
  const parentDir = path.dirname(parentFactoryPath);
  const rebasedParent: FactoryManifest = {
    ...parent.factory,
    config: {
      ...parent.factory.config,
      workflow: {
        ...parent.factory.config.workflow,
        steps: parent.factory.config.workflow.steps.map((step) => {
          if (step.kind === "work" && (step.worker.startsWith("./") || step.worker.startsWith("../"))) {
            return {
              ...step,
              worker: path.relative(localDir, path.resolve(parentDir, step.worker)),
            };
          }
          if (
            step.kind === "verify" &&
            (step.holdoutSuite.startsWith("./") || step.holdoutSuite.startsWith("../"))
          ) {
            return {
              ...step,
              holdoutSuite: path.relative(localDir, path.resolve(parentDir, step.holdoutSuite)),
            };
          }
          if (
            step.kind === "factory" &&
            (step.uses.startsWith("./") || step.uses.startsWith("../"))
          ) {
            return {
              ...step,
              uses: path.relative(localDir, path.resolve(parentDir, step.uses)),
            };
          }
          return step;
        }),
      },
    },
  };

  // If the child factory defines no local steps, allow inheriting parent steps seamlessly
  const mergedFactory = mergeFactoryManifests(rebasedParent, localFactory);
  const mergedGates = mergeGates(parent.gates, localGates);

  return {
    factory: mergedFactory,
    gates: mergedGates,
    inheritanceChain: [...parent.inheritanceChain, absPath],
  };
}
