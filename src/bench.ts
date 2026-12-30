// node src/bench.ts [--trials N] [--only id,id] [--max-usd N] [--claude-code]
// Runs the agents on the seeded bugs and records every result, including failures. This spends API credit, or plan usage with --claude-code.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cases } from "../cases/index.ts";
import { apiRunner, MODEL, repair, type RunEvent } from "./agent.ts";
import { claudeCodeAgent } from "./claude-code.ts";

const { values } = parseArgs({ options: { trials: { type: "string", default: "1" }, only: { type: "string" }, "max-usd": { type: "string", default: "5" }, "claude-code": { type: "boolean", default: false } } });
const RUNS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../runs");
const only = values.only?.split(",");
const jobs = Array.from({ length: Number(values.trials) }, (_, trial) => cases.filter((c) => !only || only.includes(c.id)).map((c) => ({ c, trial }))).flat();
type Row = { at: string; model: string; via: string; id: string; trial: number; status: string; hidden: string; firstHidden: string; rounds: number; usd: number; seconds: number; reason: string };
const rows: Row[] = [];
const runner = values["claude-code"] ? claudeCodeAgent : apiRunner();
let spent = 0, skipped = 0;
await mkdir(RUNS, { recursive: true });

// Append-only and saved after every run: nothing already recorded is removed or replaced.
function save(row: Row) {
  const file = path.join(RUNS, "summary.json");
  const history: Row[] = [...(existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).rows : []), row];
  const finished = history.filter((r) => r.status !== "error");
  writeFileSync(file, JSON.stringify({ fixed: finished.filter((r) => r.status === "fixed").length, finished: finished.length, errors: history.length - finished.length, rows: history }, null, 2));
}

async function lane() {
  for (let job; (job = jobs.shift()); ) {
    if (spent >= Number(values["max-usd"])) { skipped++; continue; }
    const { c, trial } = job, events: RunEvent[] = [];
    await repair(c, (e) => events.push(e), runner);
    const end = events.at(-1) as Extract<RunEvent, { type: "end" }>;
    const gate = events.find((e) => e.type === "gate");
    spent += end.usd;
    rows.push({ at: new Date().toISOString(), model: MODEL, via: values["claude-code"] ? "claude-code" : "api", id: c.id, trial, status: end.status, hidden: gate ? `${gate.hidden.passed}/${gate.hidden.total}` : "-", firstHidden: gate ? `${gate.firstHidden ?? gate.hidden.passed}/${gate.hidden.total}` : "-", rounds: events.filter((e) => e.type === "skeptic").length, usd: +end.usd.toFixed(4), seconds: Math.round(end.ms / 1000), reason: end.reason });
    save(rows.at(-1)!);
    console.log(rows.at(-1));
    if (end.status === "error") { skipped += jobs.length; jobs.length = 0; } // an outage or usage limit would fail the rest too
    // The page shows the first completed run of each ticket, whatever its outcome. Later runs never replace it.
    const file = path.join(RUNS, `${c.id}.json`);
    if (end.status !== "error" && !existsSync(file)) await writeFile(file, JSON.stringify({ recordedAt: new Date().toISOString(), events }));
  }
}
await Promise.all(Array.from({ length: 3 }, lane));
const fixed = rows.filter((r) => r.status === "fixed").length;
console.table(rows);
console.log(`${fixed}/${rows.length} fixed, $${spent.toFixed(2)} spent${skipped ? `, ${skipped} skipped at the spending cap` : ""}`);
process.exit(0);
