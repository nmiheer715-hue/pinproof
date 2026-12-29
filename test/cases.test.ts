// Proves the benchmark itself: every bug shows, every reference fix passes everything.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { cases } from "../cases/index.ts";
import { runChecks } from "../src/checks.ts";
import { compile } from "../src/compile.ts";

describe("cases", { concurrency: 5 }, () => cases.forEach((c) => void test(c.id, async () => {
  const buggy = await compile(c.buggy);
  if (buggy.ok) {
    const seen = await runChecks(buggy, c, c.visible);
    console.log(`${c.id}: ${seen.filter((r) => !r.pass).map((r) => `${r.name}: ${r.observed}`).join(" | ")}`);
    assert.ok(seen.some((r) => !r.pass), "bug is not visible");
  } else assert.equal(c.id, "wont-build", buggy.log);
  const fixed = await compile(c.reference);
  assert.ok(fixed.ok, fixed.log);
  const bad = (await runChecks(fixed, c, [...c.visible, ...c.hidden])).filter((r) => !r.pass);
  assert.deepEqual(bad.map((r) => `${r.name}: ${r.observed}`), []);
})));
