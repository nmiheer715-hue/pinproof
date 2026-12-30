// Rebuilds every recorded fix and runs all its checks again, so a published result can always be reproduced.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { stepperJustAhead } from "../cases/hard.ts";
import { cases } from "../cases/index.ts";
import type { RunEvent } from "../src/agent.ts";
import { runChecks } from "../src/checks.ts";
import { compile } from "../src/compile.ts";
import { simulateInPool } from "../src/pool.ts";

describe("recordings", { concurrency: 5 }, () => {
  for (const c of cases) {
    const file = new URL(`../runs/${c.id}.json`, import.meta.url);
    if (!existsSync(file)) continue;
    const { events } = JSON.parse(readFileSync(file, "utf8")) as { events: RunEvent[] };
    const end = events.at(-1)!;
    if (end.type !== "end" || end.status !== "fixed") continue;
    void test(c.id, async () => {
      const b = await compile(events.findLast((e) => e.type === "source")!.source);
      assert.ok(b.ok, b.log);
      assert.deepEqual((await runChecks(b, c, [...c.visible, ...c.hidden, ...(c.id === "lost-position" ? [stepperJustAhead] : [])])).filter((r) => !r.pass).map((r) => `${r.name}: ${r.observed}`), []);
    });
  }
  void test("bytes received while the board is printing are not lost", async () => {
    const b = await compile(`void setup() { Serial.begin(115200); }
unsigned int n = 0;
void loop() { while (Serial.available()) { Serial.read(); n++; } Serial.println(n); }`);
    const t = await simulateInPool(b, { duration_ms: 700, stimuli: [{ at_ms: 50, type: "serial", text: "x".repeat(500) }] });
    assert.equal(t.lines().at(-1)!.text, "500");
  });
});
