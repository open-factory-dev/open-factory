import readline from "node:readline";
import { createInterface } from "node:readline/promises";

/**
 * Open Factory CLI Prompt Layout Rules:
 * 1. Vertical (`askVertical`, ↑/↓) is the default for all top-level step choices
 *    and standalone selectors so every option's description is visible at once.
 *    Each prompt collapses cleanly to a single rail line once confirmed.
 * 2. Horizontal (`askInline`, ←/→ or ↑/↓) is reserved strictly for:
 *    - nested sub-options inside a repeating multi-step builder (e.g. configuring
 *      each node's Runner / Access / Channel / Loopback inside Step 4), and
 *    - compact 2-option binary confirms (`yes / no`, `paste now / later`).
 * 3. Multi-select (`askMulti`, ■/□) is always vertical with Space to toggle.
 */

const useColor = Boolean(process.stdout.isTTY && !process.env.NO_COLOR);

export const ui = {
  bold: (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
  cyan: (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s),
  green: (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
  white: (s: string) => (useColor ? `\x1b[37m${s}\x1b[0m` : s),
};

export const glyph = {
  railTop: ui.dim("┌"),
  rail: ui.dim("│"),
  railEnd: ui.dim("└"),
  active: ui.cyan("◆"),
  done: ui.green("◇"),
  ok: ui.green("✓"),
  warn: ui.yellow("!"),
  radioOn: ui.cyan("●"),
  radioOff: ui.dim("○"),
  boxOn: ui.cyan("■"),
  boxOff: ui.dim("□"),
  arrow: ui.dim("──▶"),
  caret: ui.dim("›"),
};

export interface SelectChoice<T extends string = string> {
  value: T;
  label: string;
  hint?: string;
  selected?: boolean;
}

export class PromptCancelledError extends Error {
  constructor() {
    super("Scaffolding cancelled by user.");
    this.name = "PromptCancelledError";
  }
}

export function railIntro(title: string, subtitle?: string): void {
  const sub = subtitle ? `  ${ui.dim(subtitle)}` : "";
  console.log(`\n${glyph.railTop}  ${ui.bold(title)}${sub}`);
  console.log(glyph.rail);
}

export function railStepStart(stepNum: number, totalSteps: number, title: string, detail?: string): void {
  const stepTag = ui.dim(`Step ${stepNum} of ${totalSteps}`);
  const extra = detail ? `  ${ui.dim(detail)}` : "";
  console.log(`${glyph.active}  ${stepTag} · ${ui.bold(title)}${extra}`);
}

export function railStepDone(stepNum: number, totalSteps: number, title: string, summary: string): void {
  const stepTag = ui.dim(`Step ${stepNum} of ${totalSteps}`);
  console.log(`${glyph.done}  ${stepTag} · ${ui.dim(title)}  ${ui.cyan(summary)}`);
  console.log(glyph.rail);
}

export function railLine(text = ""): void {
  console.log(text ? `${glyph.rail}  ${text}` : glyph.rail);
}

export function railOutro(title: string, details: Array<[string, string]>): void {
  console.log(`${glyph.railEnd}  ${glyph.ok} ${ui.bold(title)}`);
  for (const [k, v] of details) {
    console.log(`     ${ui.dim(k.padEnd(10))} ${v}`);
  }
  console.log("");
}

export async function askText(label: string, defaultValue = ""): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const defHint = defaultValue ? ` ${ui.dim(`(${defaultValue})`)}` : "";
    const answer = await rl.question(`${glyph.rail}  ${ui.bold(label)}${defHint} ${glyph.caret} `);
    const trimmed = answer.trim();
    return trimmed.length > 0 ? trimmed : defaultValue;
  } finally {
    rl.close();
  }
}

/**
 * Compact inline horizontal radio selector (`●` / `○`) with `←`/`→` + Enter.
 * Collapses cleanly to one rail line on confirm.
 */
export async function askInline<T extends string>(
  label: string,
  choices: Array<SelectChoice<T>>,
  defaultIndex = 0,
): Promise<T> {
  if (choices.length === 0) throw new Error("askInline requires at least one choice");

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(
      `${glyph.rail}  ${ui.bold(label)}: ${choices.map((c, i) => `${i + 1}) ${c.label}`).join("   ")}`,
    );
    const raw = await askText("Choose", String(defaultIndex + 1));
    const idx = Math.max(0, Math.min(choices.length - 1, (Number.parseInt(raw, 10) || defaultIndex + 1) - 1));
    return choices[idx]!.value;
  }

  let cursor = Math.max(0, Math.min(choices.length - 1, defaultIndex));
  let renderedLines = 0;

  const render = (finalized = false): void => {
    if (renderedLines > 0) {
      process.stdout.write(`\x1b[${renderedLines}A\x1b[0J`);
    }
    if (finalized) {
      const picked = choices[cursor]!;
      process.stdout.write(
        `${glyph.rail}  ${ui.dim(label.padEnd(11))} ${glyph.radioOn} ${ui.bold(picked.label)}\n`,
      );
      renderedLines = 1;
      return;
    }

    const row = choices
      .map((c, idx) =>
        idx === cursor
          ? `${glyph.radioOn} ${ui.cyan(ui.bold(c.label))}`
          : `${glyph.radioOff} ${ui.dim(c.label)}`,
      )
      .join("   ");

    const hint = choices[cursor]?.hint;
    const lines = [
      `${glyph.rail}  ${ui.bold(label.padEnd(11))} ${row}`,
      ...(hint
        ? [`${glyph.rail}  ${" ".repeat(11)} ${ui.dim(hint)}`]
        : [`${glyph.rail}  ${" ".repeat(11)} ${ui.dim("←/→ select · Enter confirm")}`]),
    ];
    process.stdout.write(lines.join("\n") + "\n");
    renderedLines = lines.length;
  };

  return new Promise<T>((resolve, reject) => {
    readline.emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const cleanup = () => {
      process.stdin.removeListener("keypress", onKeypress);
      process.stdin.setRawMode(Boolean(wasRaw));
      process.stdin.pause();
    };

    const onKeypress = (_str: string, key: readline.Key) => {
      if (key.ctrl && key.name === "c") {
        cleanup();
        process.stdout.write("\n");
        reject(new PromptCancelledError());
        return;
      }
      if (key.name === "left" || key.name === "h" || key.name === "up" || key.name === "k") {
        cursor = (cursor - 1 + choices.length) % choices.length;
        render(false);
      } else if (
        key.name === "right" ||
        key.name === "l" ||
        key.name === "down" ||
        key.name === "j" ||
        key.name === "tab"
      ) {
        cursor = (cursor + 1) % choices.length;
        render(false);
      } else if (key.name === "return") {
        render(true);
        cleanup();
        resolve(choices[cursor]!.value);
      }
    };

    process.stdin.on("keypress", onKeypress);
    render(false);
  });
}

/**
 * Clean vertical radio list (`●` / `○`) with `↑`/`↓` + Enter for descriptive options.
 */
export async function askVertical<T extends string>(
  question: string,
  choices: Array<SelectChoice<T>>,
  defaultIndex = 0,
): Promise<T> {
  if (choices.length === 0) throw new Error("askVertical requires at least one choice");

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(`${glyph.rail}  ${ui.bold(question)}`);
    choices.forEach((c, idx) => {
      console.log(`${glyph.rail}  ${idx + 1}. ${c.label}${c.hint ? ` — ${c.hint}` : ""}`);
    });
    const raw = await askText("Choose", String(defaultIndex + 1));
    const idx = Math.max(0, Math.min(choices.length - 1, (Number.parseInt(raw, 10) || defaultIndex + 1) - 1));
    return choices[idx]!.value;
  }

  let cursor = Math.max(0, Math.min(choices.length - 1, defaultIndex));
  let renderedLines = 0;
  const maxLabelLen = Math.max(...choices.map((c) => c.label.length), 10);

  const render = (finalized = false): void => {
    if (renderedLines > 0) {
      process.stdout.write(`\x1b[${renderedLines}A\x1b[0J`);
    }
    if (finalized) {
      const picked = choices[cursor]!;
      process.stdout.write(
        `${glyph.rail}  ${ui.dim(question)}  ${glyph.radioOn} ${ui.bold(picked.label)}\n`,
      );
      renderedLines = 1;
      return;
    }

    const lines = [
      `${glyph.rail}  ${ui.bold(question)}  ${ui.dim("(↑/↓ move · Enter select)")}`,
      ...choices.map((c, idx) => {
        const active = idx === cursor;
        const dot = active ? glyph.radioOn : glyph.radioOff;
        const padded = c.label.padEnd(maxLabelLen + 2);
        const lbl = active ? ui.cyan(ui.bold(padded)) : ui.white(padded);
        const hint = c.hint ? ui.dim(c.hint) : "";
        return `${glyph.rail}  ${dot} ${lbl}${hint}`;
      }),
    ];
    process.stdout.write(lines.join("\n") + "\n");
    renderedLines = lines.length;
  };

  return new Promise<T>((resolve, reject) => {
    readline.emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const cleanup = () => {
      process.stdin.removeListener("keypress", onKeypress);
      process.stdin.setRawMode(Boolean(wasRaw));
      process.stdin.pause();
    };

    const onKeypress = (_str: string, key: readline.Key) => {
      if (key.ctrl && key.name === "c") {
        cleanup();
        process.stdout.write("\n");
        reject(new PromptCancelledError());
        return;
      }
      if (key.name === "up" || key.name === "k") {
        cursor = (cursor - 1 + choices.length) % choices.length;
        render(false);
      } else if (key.name === "down" || key.name === "j") {
        cursor = (cursor + 1) % choices.length;
        render(false);
      } else if (key.name === "return") {
        render(true);
        cleanup();
        resolve(choices[cursor]!.value);
      }
    };

    process.stdin.on("keypress", onKeypress);
    render(false);
  });
}

/**
 * Clean square multi-select list (`■` / `□`) with `↑`/`↓` + Space + Enter.
 */
export async function askMulti<T extends string>(
  question: string,
  choices: Array<SelectChoice<T>>,
): Promise<T[]> {
  if (choices.length === 0) return [];

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(`${glyph.rail}  ${ui.bold(question)}`);
    choices.forEach((c, idx) => {
      console.log(`${glyph.rail}  ${idx + 1}. ${c.selected ? "■" : "□"} ${c.label}`);
    });
    const defaults = choices
      .map((c, idx) => (c.selected ? String(idx + 1) : ""))
      .filter(Boolean)
      .join(",");
    const raw = await askText("Choose numbers (comma-separated or none)", defaults || "none");
    if (raw.toLowerCase() === "none") return [];
    const indices = raw
      .split(",")
      .map((s) => Number.parseInt(s.trim(), 10) - 1)
      .filter((n) => !Number.isNaN(n) && n >= 0 && n < choices.length);
    return Array.from(new Set(indices)).map((i) => choices[i]!.value);
  }

  let cursor = 0;
  const selected = new Set<number>(
    choices.map((c, idx) => (c.selected ? idx : -1)).filter((i) => i >= 0),
  );
  let renderedLines = 0;
  const maxLabelLen = Math.max(...choices.map((c) => c.label.length), 10);

  const render = (finalized = false): void => {
    if (renderedLines > 0) {
      process.stdout.write(`\x1b[${renderedLines}A\x1b[0J`);
    }
    if (finalized) {
      const picked = choices.filter((_, i) => selected.has(i)).map((c) => c.label);
      process.stdout.write(
        `${glyph.rail}  ${ui.dim(question)}  ${glyph.boxOn} ${ui.bold(picked.length ? picked.join(", ") : "none")}\n`,
      );
      renderedLines = 1;
      return;
    }

    const lines = [
      `${glyph.rail}  ${ui.bold(question)}  ${ui.dim("(↑/↓ move · Space toggle · Enter confirm)")}`,
      ...choices.map((c, idx) => {
        const active = idx === cursor;
        const box = selected.has(idx) ? glyph.boxOn : glyph.boxOff;
        const padded = c.label.padEnd(maxLabelLen + 2);
        const lbl = active ? ui.cyan(ui.bold(padded)) : ui.white(padded);
        const hint = c.hint ? ui.dim(c.hint) : "";
        return `${glyph.rail}  ${box} ${lbl}${hint}`;
      }),
    ];
    process.stdout.write(lines.join("\n") + "\n");
    renderedLines = lines.length;
  };

  return new Promise<T[]>((resolve, reject) => {
    readline.emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const cleanup = () => {
      process.stdin.removeListener("keypress", onKeypress);
      process.stdin.setRawMode(Boolean(wasRaw));
      process.stdin.pause();
    };

    const onKeypress = (_str: string, key: readline.Key) => {
      if (key.ctrl && key.name === "c") {
        cleanup();
        process.stdout.write("\n");
        reject(new PromptCancelledError());
        return;
      }
      if (key.name === "up" || key.name === "k") {
        cursor = (cursor - 1 + choices.length) % choices.length;
        render(false);
      } else if (key.name === "down" || key.name === "j") {
        cursor = (cursor + 1) % choices.length;
        render(false);
      } else if (key.name === "space") {
        if (selected.has(cursor)) selected.delete(cursor);
        else selected.add(cursor);
        render(false);
      } else if (key.name === "return") {
        render(true);
        cleanup();
        resolve(choices.filter((_, i) => selected.has(i)).map((c) => c.value));
      }
    };

    process.stdin.on("keypress", onKeypress);
    render(false);
  });
}

export async function askConfirm(label: string, defaultYes = true): Promise<boolean> {
  const res = await askInline<"yes" | "no">(
    label,
    [
      { value: "yes", label: "yes" },
      { value: "no", label: "no" },
    ],
    defaultYes ? 0 : 1,
  );
  return res === "yes";
}
