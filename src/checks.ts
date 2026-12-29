import type { Build } from "./compile.ts";
import { simulateInPool } from "./pool.ts";
import { type Edge, type Scenario, type Stimulus, type Trace } from "./sim.ts";

export interface Verdict { pass: boolean; observed: string }
export interface Check { name: string; scenario: Scenario; judge: (t: Trace) => Verdict }
export interface Case {
  id: string;
  title: string;
  category: string;
  /** What a user would write in a bug ticket. Never names the cause. */
  report: string;
  spec: string;
  wiring: string;
  /** Pin to draw on the page. */
  probe: number;
  /** Part of the trace to draw, in ms, when the whole run is too dense to read. */
  zoom?: [number, number];
  /** Resting state of the bench, applied before every scenario. */
  bench: Stimulus[];
  buggy: string;
  reference: string;
  visible: Check[];
  /** Never shown to an agent, including on failure. */
  hidden: Check[];
}
export interface CheckResult extends Verdict { name: string; trace: Trace; clockOffsetMs: number }

export async function runChecks(build: Build, c: Case, checks: Check[]): Promise<CheckResult[]> {
  return Promise.all(checks.map(async (check) => {
    const trace = await simulateInPool(build, { ...check.scenario, stimuli: [...c.bench, ...(check.scenario.stimuli ?? [])] });
    return { name: check.name, trace, clockOffsetMs: check.scenario.clock_offset_ms ?? 0, ...check.judge(trace) };
  }));
}

// ---- helpers for writing checks ----
export const verdict = (pass: boolean, observed: string): Verdict => ({ pass, observed });
export const all = (...v: Verdict[]): Verdict => verdict(v.every((x) => x.pass), v.map((x) => x.observed).join("; "));

/** Every gap between level changes in the window must be near `ms`, with no long silence at either end. */
export function toggles(t: Trace, pin: number, ms: number, tol: number, from: number, to: number): Verdict {
  const e = t.edges(pin, from, to);
  const times = [from, ...e.map((x) => x.ms), to];
  const gaps = times.slice(1).map((x, i) => x - times[i]!);
  const inner = gaps.slice(1, -1);
  const pass = e.length >= 2 && inner.every((g) => Math.abs(g - ms) <= tol) && Math.max(gaps[0]!, gaps.at(-1)!) <= ms + tol;
  return verdict(pass, e.length < 2 ? `only ${e.length} level changes between ${from} and ${to} ms, expected one every ${ms} ms`
    : `${e.length} level changes, gaps ${Math.min(...inner).toFixed(3)} to ${Math.max(...inner).toFixed(3)} ms, longest silence ${Math.max(...gaps).toFixed(1)} ms, expected ${ms} ms`);
}
export const levelIs = (t: Trace, pin: number, ms: number, want: 0 | 1): Verdict => {
  const got = t.level(pin, ms);
  return verdict(got === want, `pin ${pin} at ${ms} ms is ${got === null ? "not driven" : got ? "HIGH" : "LOW"}, expected ${want ? "HIGH" : "LOW"}`);
};
export const changes = (t: Trace, pin: number, from: number, to: number, want: number): Verdict => {
  const n = t.edges(pin, from, to).length;
  return verdict(n === want, `pin ${pin} changed ${n} times between ${from} and ${to} ms, expected ${want}`);
};
export const firstLine = (t: Trace, re: RegExp, from = 0) => t.lines().find((l) => l.ms >= from && re.test(l.text));
export const says = (t: Trace, re: RegExp, from = 0): Verdict => {
  const hit = firstLine(t, re, from);
  const after = t.lines().filter((l) => l.ms >= from).slice(0, 4).map((l) => l.text);
  return verdict(!!hit, hit ? `serial printed ${JSON.stringify(hit.text)}` : `expected serial line ${re} after ${from} ms, got ${JSON.stringify(after)}`);
};
/** A button to ground with a pull-up: low while pressed. `bounce` adds contact chatter at both ends. */
export function press(pin: number, at: number, hold: number, bounce: number[] = []): Stimulus[] {
  const out: Stimulus[] = [];
  for (const [start, settled] of [[at, 0], [at + hold, 1]] as const) {
    let ms = start, level = settled as 0 | 1;
    out.push({ at_ms: ms, type: "pin", pin, level });
    for (const gap of bounce) out.push({ at_ms: (ms += gap), type: "pin", pin, level: (level = level ? 0 : 1) });
  }
  return out;
}
export type { Edge };
