import readline from "node:readline";
import { createInterface } from "node:readline/promises";

const useColor = Boolean(process.stdout.isTTY && !process.env.NO_COLOR);

export const ui = {
  bold: (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
  cyan: (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s),
  green: (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
  magenta: (s: string) => (useColor ? `\x1b[35m${s}\x1b[0m` : s),
  pillActive: (s: string) => (useColor ? `\x1b[46m\x1b[30m\x1b[1m ${s} \x1b[0m` : `[${s}]`),
  pillDone: (s: string) => (useColor ? `\x1b[42m\x1b[30m\x1b[1m ${s} \x1b[0m` : `[${s}]`),
  pillMuted: (s: string) => (useColor ? `\x1b[2m ${s} \x1b[0m` : ` ${s} `),
};

// Strip ANSI codes for accurate visual width calculations
export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

export interface SelectChoice<T extends string = string> {
  value: T;
  label: string;
  hint?: string;
  selected?: boolean;
  accent?: "default" | "done";
}

export class PromptCancelledError extends Error {
  constructor() {
    super("Scaffolding cancelled by user.");
    this.name = "PromptCancelledError";
  }
}

export async function askText(question: string, defaultValue = ""): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const suffix = defaultValue ? ` ${ui.dim(`[${defaultValue}]`)}` : "";
    const answer = await rl.question(`${ui.cyan("?")} ${ui.bold(question)}${suffix} `);
    const trimmed = answer.trim();
    return trimmed.length > 0 ? trimmed : defaultValue;
  } finally {
    rl.close();
  }
}

export async function askConfirm(question: string, defaultYes = true): Promise<boolean> {
  if (process.stdin.isTTY && process.stdout.isTTY) {
    const res = await askHorizontal<"yes" | "no">(
      question,
      [
        { value: "yes", label: "Yes", accent: "done" },
        { value: "no", label: "No" },
      ],
      defaultYes ? 0 : 1,
    );
    return res === "yes";
  }
  const hint = defaultYes ? "Y/n" : "y/N";
  const ans = (await askText(`${question} (${hint})`, defaultYes ? "y" : "n")).toLowerCase();
  return ans === "y" || ans === "yes";
}

/**
 * Compact 1-line horizontal pill selector (`←`/`→` + Enter).
 * Collapses into a clean single-line summary after selection so the terminal never feels long.
 */
export async function askHorizontal<T extends string>(
  label: string,
  choices: Array<SelectChoice<T>>,
  defaultIndex = 0,
): Promise<T> {
  if (choices.length === 0) throw new Error("askHorizontal requires at least one choice");

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(`${ui.cyan("?")} ${ui.bold(label)}: ${choices.map((c, i) => `${i + 1}) ${c.label}`).join("  ")}`);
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
        `${ui.green("✔")} ${ui.bold(label.padEnd(11))} ${ui.cyan(picked.label)}\n`,
      );
      renderedLines = 1;
      return;
    }

    const pills = choices
      .map((c, idx) => {
        if (idx !== cursor) return ui.pillMuted(c.label);
        return c.accent === "done" ? ui.pillDone(c.label) : ui.pillActive(c.label);
      })
      .join(" ");

    const hint = choices[cursor]?.hint ?? "";
    const lines = [
      `${ui.cyan("?")} ${ui.bold(label.padEnd(11))} ${ui.dim("◀")} ${pills} ${ui.dim("▶")}`,
      ...(hint ? [`  ${ui.dim("↳ " + hint)}`] : []),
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
      if (key.name === "left" || key.name === "h") {
        cursor = (cursor - 1 + choices.length) % choices.length;
        render(false);
      } else if (key.name === "right" || key.name === "l" || key.name === "tab") {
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
 * Interactive single-screen live canvas + horizontal action bar.
 * Redraws the live boxed preview in place on every keypress without scrolling the terminal!
 */
export async function runHorizontalCanvas<T extends string>(params: {
  renderPreview: () => string[];
  actions: Array<SelectChoice<T>>;
  initialIndex?: number;
  footerHint?: string;
  hotkeys?: Record<string, T>;
}): Promise<{ action: T; linesRendered: number }> {
  const { renderPreview, actions, footerHint, hotkeys = {} } = params;

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    for (const line of renderPreview()) console.log(line);
    const picked = await askHorizontal("Action", actions, params.initialIndex ?? 0);
    return { action: picked, linesRendered: 0 };
  }

  let cursor = Math.max(0, Math.min(actions.length - 1, params.initialIndex ?? 0));
  let renderedLines = 0;

  const draw = (): void => {
    if (renderedLines > 0) {
      process.stdout.write(`\x1b[${renderedLines}A\x1b[0J`);
    }
    const preview = renderPreview();
    const pills = actions
      .map((a, idx) => {
        if (idx !== cursor) return ui.pillMuted(a.label);
        return a.accent === "done" ? ui.pillDone(a.label) : ui.pillActive(a.label);
      })
      .join(" ");

    const activeHint = actions[cursor]?.hint ?? "";
    const lines = [
      ...preview,
      "",
      `  ${pills}`,
      `  ${ui.dim(activeHint || footerHint || "←/→ move · Enter select")}`,
      ...(footerHint && activeHint ? [`  ${ui.dim(footerHint)}`] : []),
    ];
    process.stdout.write(lines.join("\n") + "\n");
    renderedLines = lines.length;
  };

  return new Promise((resolve, reject) => {
    readline.emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const cleanup = () => {
      process.stdin.removeListener("keypress", onKeypress);
      process.stdin.setRawMode(Boolean(wasRaw));
      process.stdin.pause();
    };

    const finish = (action: T) => {
      // Clear the canvas cleanly before returning so next state redraws cleanly in place
      if (renderedLines > 0) {
        process.stdout.write(`\x1b[${renderedLines}A\x1b[0J`);
      }
      cleanup();
      resolve({ action, linesRendered: renderedLines });
    };

    const onKeypress = (str: string, key: readline.Key) => {
      if (key.ctrl && key.name === "c") {
        cleanup();
        process.stdout.write("\n");
        reject(new PromptCancelledError());
        return;
      }
      if (key.name === "backspace" && hotkeys["backspace"]) {
        finish(hotkeys["backspace"]);
        return;
      }
      if (str && hotkeys[str]) {
        finish(hotkeys[str]!);
        return;
      }
      if (key.name === "left" || key.name === "h") {
        cursor = (cursor - 1 + actions.length) % actions.length;
        draw();
      } else if (key.name === "right" || key.name === "l" || key.name === "tab") {
        cursor = (cursor + 1) % actions.length;
        draw();
      } else if (key.name === "return") {
        finish(actions[cursor]!.value);
      }
    };

    process.stdin.on("keypress", onKeypress);
    draw();
  });
}

/**
 * Renders a crisp left-rail Unicode card (immune to terminal emoji width variance).
 */
export function renderBox(lines: string[], width = 72): string[] {
  const barWidth = Math.max(40, Math.min(width, (process.stdout.columns || width) - 4));
  const top = ui.dim(`╭${"─".repeat(barWidth)}`);
  const bottom = ui.dim(`╰${"─".repeat(barWidth)}`);
  const body = lines.map((line) => `${ui.dim("│")}  ${line}`);
  return [top, ...body, bottom];
}

/**
 * Clean vertical selector (`↑`/`↓` + Enter) for descriptive first-time choices.
 */
export async function askVertical<T extends string>(
  question: string,
  choices: Array<SelectChoice<T>>,
  defaultIndex = 0,
): Promise<T> {
  if (choices.length === 0) throw new Error("askVertical requires at least one choice");

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(`${ui.cyan("?")} ${ui.bold(question)}`);
    choices.forEach((c, idx) => {
      console.log(`  ${idx + 1}. ${c.label}${c.hint ? ` — ${c.hint}` : ""}`);
    });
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
      process.stdout.write(`${ui.green("✔")} ${ui.bold(question)} ${ui.cyan(picked.label)}\n`);
      renderedLines = 1;
      return;
    }
    const lines = [
      `${ui.cyan("?")} ${ui.bold(question)} ${ui.dim("(↑/↓ move, Enter select)")}`,
      ...choices.map((c, idx) => {
        const active = idx === cursor;
        const ptr = active ? ui.cyan("❯") : " ";
        const lbl = active ? ui.cyan(ui.bold(c.label)) : c.label;
        const hint = c.hint ? `  ${ui.dim(c.hint)}` : "";
        return `  ${ptr} ${lbl}${hint}`;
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

export async function askSelect<T extends string>(
  question: string,
  choices: Array<SelectChoice<T>>,
  defaultIndex = 0,
): Promise<T> {
  return askHorizontal(question, choices, defaultIndex);
}
