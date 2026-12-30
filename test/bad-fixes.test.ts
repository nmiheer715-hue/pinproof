// The Skeptic test only means something if each planted fix fools the visible checks and is really wrong.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { badFixes } from "../cases/bad-fixes.ts";
import { cases } from "../cases/index.ts";
import { runChecks } from "../src/checks.ts";
import { compile } from "../src/compile.ts";

describe("bad fixes", { concurrency: 5 }, () => badFixes.forEach((bad) => void test(bad.id, async () => {
  const c = cases.find((x) => x.id === bad.id)!, b = await compile(bad.source);
  assert.ok(b.ok, b.log);
  const seen = (await runChecks(b, c, c.visible)).filter((r) => !r.pass);
  assert.deepEqual(seen.map((r) => `${r.name}: ${r.observed}`), []);
  const hidden = (await runChecks(b, c, [...c.hidden, ...(bad.proof ? [bad.proof] : [])])).filter((r) => !r.pass);
  console.log(`${bad.id}: fails ${hidden.length} unseen: ${hidden.map((r) => r.name).join(", ")}`);
  assert.ok(hidden.length > 0, "no hidden check fails");
})));
