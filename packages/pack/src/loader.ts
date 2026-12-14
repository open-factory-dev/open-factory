import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYamlLib } from "yaml";
import {
  FactoryManifestSchema,
  GateManifestSchema,
  PluginManifestSchema,
  TaskSchema,
  type FactoryManifest,
  type GateManifest,
  type PluginManifest,
  type Task,
} from "@open-factory/spec";

export function parseFactoryYaml(yamlText: string): FactoryManifest {
  const raw = parseYaml(yamlText);
  return FactoryManifestSchema.parse(raw);
}

export function parseGateYaml(yamlText: string): GateManifest {
  const raw = parseYaml(yamlText);
  return GateManifestSchema.parse(raw);
}

export async function loadFactoryFile(filePath: string): Promise<FactoryManifest> {
  const content = await readFile(filePath, "utf8");
  return parseFactoryYaml(content);
}

export async function loadGateFile(filePath: string): Promise<GateManifest> {
  const content = await readFile(filePath, "utf8");
  return parseGateYaml(content);
}

export async function loadGatesFromDir(dirPath: string): Promise<GateManifest[]> {
  let entries: string[];
  try {
    entries = await readdir(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw err;
  }

  const yamlFiles = entries
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .sort();

  const gates: GateManifest[] = [];
  for (const file of yamlFiles) {
    gates.push(await loadGateFile(path.join(dirPath, file)));
  }
  return gates;
}

export function stringifyYaml(doc: unknown): string {
  return stringifyYamlLib(doc, { lineWidth: 100, indent: 2 });
}

export function parsePluginYaml(yamlText: string): PluginManifest {
  const raw = parseYaml(yamlText);
  return PluginManifestSchema.parse(raw);
}

export async function loadPluginManifest(filePath: string): Promise<PluginManifest> {
  const content = await readFile(filePath, "utf8");
  return parsePluginYaml(content);
}

export async function loadTaskFile(filePath: string): Promise<Task> {
  const content = await readFile(filePath, "utf8");
  const raw = filePath.endsWith(".yaml") || filePath.endsWith(".yml")
    ? parseYaml(content)
    : JSON.parse(content);
  return TaskSchema.parse(raw);
}
