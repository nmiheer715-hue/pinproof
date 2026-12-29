// What the broken firmware does on the board. Needs no model.
// `node src/evidence.ts` writes every trace to PINPROOF_EVIDENCE, so a small host can serve them without simulating.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { cases } from "../cases/index.ts";
import { publicChecks, waves } from "./agent.ts";
import { runChecks, type Case } from "./checks.ts";
import { compile } from "./compile.ts";

const DIR = process.env.PINPROOF_EVIDENCE;
const memory = new Map<string, Promise<unknown>>();

async function measure(c: Case) {
  const b = await compile(c.buggy);
  const r = b.ok ? await runChecks(b, c, c.visible) : [];
  return { ok: b.ok, log: b.log, checks: publicChecks(r), before: waves(r, c) };
}

export function evidenceFor(c: Case): Promise<unknown> {
  let e = memory.get(c.id);
  if (!e) {
    const file = DIR && path.join(DIR, `${c.id}.json`);
    e = file && existsSync(file) ? readFile(file, "utf8").then(JSON.parse) : measure(c);
    e.catch(() => memory.delete(c.id));
    memory.set(c.id, e);
  }
  return e;
}

if (import.meta.main) {
  if (!DIR) throw new Error("set PINPROOF_EVIDENCE to an output folder");
  await mkdir(DIR, { recursive: true });
  for (const c of cases) await writeFile(path.join(DIR, `${c.id}.json`), JSON.stringify(await measure(c)));
  console.log(`wrote ${cases.length} traces to ${DIR}`);
  process.exit(0);
}
