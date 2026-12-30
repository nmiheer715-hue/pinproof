// node src/skeptic-bench.ts [--only id,id]
// Hands known-bad fixes to the unchanged Skeptic through a local Claude Code, and records each verdict once.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { badFixes } from "../cases/bad-fixes.ts";
import { cases } from "../cases/index.ts";
import { MODEL, repair, Stop, type RunEvent, type Runner } from "./agent.ts";
import { claudeCodeAgent } from "./claude-code.ts";

const { values } = parseArgs({ options: { only: { type: "string" } } });
const FILE = new URL("../runs/skeptic.json", import.meta.url);
const jobs = badFixes.filter((b) => !values.only || values.only.split(",").includes(b.id));

/** A stand-in Repairer that submits the bad fix once. The Skeptic is the real one. */
const plant = (buggy: string, bad: string): Runner => async (spec) => {
  if (spec.role === "skeptic") return claudeCodeAgent(spec);
  let sent = false;
  return {
    async ask() {
      if (sent) throw new Stop("the Skeptic rejected the planted fix");
      sent = true;
      await spec.call("edit", { old_text: buggy, new_text: bad });
      const r = await spec.call("submit", { root_cause: "planted", evidence: "planted" });
      if (r.error) throw new Error(r.result);
      return r.done;
    },
    async close() {},
  };
};

async function lane() {
  for (let bad; (bad = jobs.shift()); ) {
    const c = cases.find((x) => x.id === bad.id)!, events: RunEvent[] = [];
    await repair(c, (e) => events.push(e), plant(c.buggy, bad.source));
    const verdict = events.find((e) => e.type === "skeptic"), end = events.findLast((e) => e.type === "end")!;
    const row = {
      id: c.id, flaw: bad.flaw, model: MODEL, at: new Date().toISOString(),
      outcome: verdict ? (verdict.accepted ? "missed" : "caught") : "error", finding: verdict?.finding ?? end.reason,
      simulations: events.filter((e) => e.type === "tool" && e.role === "skeptic" && e.name === "simulate").length,
      usd: +end.usd.toFixed(4), seconds: Math.round(end.ms / 1000),
      steps: events.filter((e) => (e.type === "tool" || e.type === "note") && e.role === "skeptic"),
    };
    // Append-only, saved after every run.
    const rows = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : [];
    writeFileSync(FILE, JSON.stringify([...rows, row], null, 1));
    console.log(row.id, row.outcome, `$${row.usd}`, `${row.seconds}s`, row.finding.slice(0, 200).replace(/\n/g, " "));
    if (row.outcome === "error") jobs.length = 0;
  }
}
await Promise.all([lane(), lane(), lane()]);
process.exit(0);
