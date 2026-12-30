// node src/fuzz.ts [scenarios] [seed] [ticket]
// Compares the agents' recorded fixes for the hard tickets with the reference fixes on random scenarios.
import { readFileSync } from "node:fs";
import { hardCases, motion } from "../cases/hard.ts";
import type { RunEvent } from "./agent.ts";
import { compile } from "./compile.ts";
import { simulateInPool } from "./pool.ts";
import type { Scenario, Trace } from "./sim.ts";

const N = Number(process.argv[2] ?? 40);
let seed = Number(process.argv[3] ?? 1);
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const pick = <T,>(xs: T[]) => xs[int(0, xs.length - 1)]!;
const say = (at_ms: number, text: string) => ({ at_ms, type: "serial" as const, text });

function protocol(): Scenario {
  const stimuli = [];
  let at = 50;
  for (let burst = 0; burst < 3; burst++) {
    let text = "";
    for (let i = int(1, 5); i > 0; i--) {
      const alphabet = pick([[0x7e], [0x7e, 1, 2], Array.from({ length: 256 }, (_, k) => k)]);
      const body = Array.from({ length: int(1, 16) }, () => pick(alphabet));
      let f = [0x7e, body.length, ...body, body.reduce((a, b) => a ^ b, body.length)];
      const damage = int(0, 5);
      if (damage === 0) f = f.slice(0, int(1, f.length)); // cut off
      if (damage === 1) f[int(0, f.length - 1)] = pick([0x7e, 0, 255]); // corrupted
      text += String.fromCharCode(...f);
    }
    stimuli.push(say(at, text));
    at += text.length * 1.05 + pick([30, 120]); // sometimes shorter than the 50 ms timeout, never close to it
  }
  // Long enough for every byte of an undecided candidate to time out in turn.
  return { duration_ms: Math.ceil(at + 1200), stimuli };
}
function stepper(): Scenario {
  let at = 50;
  return { duration_ms: 4500, stimuli: Array.from({ length: int(1, 5) }, () => { at += int(5, 350); return say(at, `G${int(-300, 300)}\n`); }) };
}
function irrigation(): Scenario {
  let at = 50;
  const stimuli = [say(at, `RUN ${int(0, 4)} ${int(0, 4)} ${int(0, 4)}\n`)];
  for (let i = int(1, 6); i > 0; i--) stimuli.push(say((at += int(40, 400)), pick(["PAUSE\n", "RESUME\n", "RESUME\n", "STOP\n", `RUN ${int(0, 45)} 1 0\n`, "PAUS\n"])));
  return { duration_ms: at + 2500, stimuli };
}
const text = (t: Trace) => t.lines().map((l) => l.text).join("|");
const differs: Record<string, (fix: Trace, ref: Trace, s: Scenario) => string | null> = {
  "missed-messages": (f, r) => (text(f) === text(r) ? null : `printed ${text(f) || "nothing"}\n    expected ${text(r) || "nothing"}`),
  "lost-position": (f, _r, s) => {
    const goal = Number((s.stimuli!.at(-1) as { text: string }).text.slice(1)), got = f.lines().map((l) => l.text);
    const v = motion(f, goal, got, Infinity);
    return v.pass && got.at(-1) === `AT ${goal}` ? null : `${v.observed}`;
  },
  "short-watered": (f, r) => {
    if (text(f) !== text(r)) return `printed ${text(f)}\n    expected ${text(r)}`;
    for (const pin of [4, 5, 6, 7]) {
      const a = f.edges(pin, 5), b = r.edges(pin, 5);
      if (a.length !== b.length || a.some((e, i) => Math.abs(e.ms - b[i]!.ms) > 20)) return `D${pin} changed at ${a.map((e) => e.ms.toFixed(0))} ms\n    expected ${b.map((e) => e.ms.toFixed(0))} ms`;
    }
    return null;
  },
};
const make: Record<string, () => Scenario> = { "missed-messages": protocol, "lost-position": stepper, "short-watered": irrigation };

for (const c of hardCases.filter((c) => !process.argv[4] || c.id === process.argv[4])) {
  const { events } = JSON.parse(readFileSync(new URL(`../runs/${c.id}.json`, import.meta.url), "utf8")) as { events: RunEvent[] };
  const source = events.findLast((e) => e.type === "source")!.source;
  const [fix, ref] = await Promise.all([compile(source), compile(c.reference)]);
  const scenarios = Array.from({ length: N }, make[c.id]!);
  const found = (await Promise.all(scenarios.map(async (s) => {
    const [f, r] = await Promise.all([simulateInPool(fix, s), simulateInPool(ref, s)]);
    const d = differs[c.id]!(f, r, s);
    return d ? [{ s, d }] : [];
  }))).flat();
  console.log(`${c.id}: ${N - found.length} of ${N} random scenarios agree`);
  for (const { s, d } of found.slice(0, 3)) console.log(`  ${JSON.stringify(s.stimuli)}\n    ${d}`);
}
process.exit(0);
