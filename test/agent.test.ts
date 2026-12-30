// Drives the orchestration with a scripted stand-in for the model. This tests the plumbing, not repair skill.
import type Anthropic from "@anthropic-ai/sdk";
import assert from "node:assert/strict";
import { test } from "node:test";
import { cases } from "../cases/index.ts";
import { apiRunner, repair, Stop, type RunEvent } from "../src/agent.ts";
import { policyError } from "../src/compile.ts";

type Step = [name: string, input: unknown];
function scripted(steps: Step[]) {
  const seen: string[] = [];
  let n = 0;
  const client = { messages: { stream: (p: Anthropic.MessageCreateParams) => ({ finalMessage: async () => {
    seen.push(JSON.stringify(p));
    const [name, input] = steps[n++] ?? assert.fail("script ran out");
    return { stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: "tool_use", id: `t${n}`, name, input }] };
  } }) } } as unknown as Anthropic;
  return { client, seen };
}
async function drive(id: string, steps: Step[]) {
  const c = cases.find((x) => x.id === id)!, events: RunEvent[] = [], s = scripted(steps);
  await repair(c, (e) => events.push(e), apiRunner(s.client));
  const pick = <T extends RunEvent["type"]>(type: T) => events.filter((e): e is Extract<RunEvent, { type: T }> => e.type === type);
  return { c, seen: s.seen, pick, end: pick("end")[0]! };
}
const submit: Step = ["submit", { root_cause: "cause", evidence: "evidence" }];
const accept: Step = ["report", { accept: true, finding: "tried hard" }];

test("a correct fix passes the gate, after a rejected submit and a rejected review", async () => {
  const r = await drive("voltmeter", [
    submit, // still broken: must bounce
    ["edit", { old_text: "raw * 5000", new_text: "(long)raw * 5000" }],
    submit, ["simulate", { duration_ms: 300, stimuli: [{ at_ms: 0, type: "analog", channel: 0, volts: 5 }] }],
    ["report", { accept: false, finding: "check 5 V" }],
    submit, accept,
  ]);
  assert.equal(r.end.status, "fixed", r.end.reason);
  assert.match(r.pick("tool")[0]!.result, /not accepted yet/);
  assert.equal(r.pick("skeptic").length, 2);
});

test("a rejected first fix is scored separately from the final one", async () => {
  const r = await drive("voltmeter", [
    ["edit", { old_text: "raw * 5000 / 1023", new_text: "raw > 600 ? 3300 : 20" }], submit, ["report", { accept: false, finding: "wrong at 2.5 V" }],
    ["edit", { old_text: "raw > 600 ? 3300 : 20", new_text: "raw * 5000L / 1023" }], submit, accept,
  ]);
  assert.equal(r.end.status, "fixed");
  assert.equal(r.pick("gate")[0]!.firstHidden, 0);
});

test("a fix that games the visible checks is caught by the hidden ones", async () => {
  const r = await drive("voltmeter", [["edit", { old_text: "raw * 5000 / 1023", new_text: "raw > 600 ? 3300 : 20" }], submit, accept]);
  assert.equal(r.end.status, "not_fixed");
  assert.ok(r.pick("gate")[0]!.visible.every((v) => v.pass));
});

test("agents never see hidden checks or the reference fix", async () => {
  const r = await drive("voltmeter", [["edit", { old_text: "raw * 5000", new_text: "(long)raw * 5000" }], submit, accept]);
  const text = r.seen.join();
  for (const h of r.c.hidden) assert.ok(!text.includes(h.name), h.name);
});

test("bad tool input is returned as an error, not run", async () => {
  const r = await drive("voltmeter", [["simulate", { duration_ms: 1e9, stimuli: [] }], ["report", {}], ["edit", { old_text: "raw * 5000", new_text: "(long)raw * 5000" }], submit, accept]);
  assert.deepEqual(r.pick("tool").slice(0, 2).map((t) => t.error), [true, true]);
});

test("the compiler refuses to read files or run assembler", () => {
  for (const s of ['#include "/etc/passwd"', '#include "../../.env"', "#include_next <stdio.h>", "#define X <a>\n#include X", 'void f(){asm(".incbin \\"x\\"");}', "#inc\\\nlude \"/etc/passwd\"", '/* */ #include "/etc/passwd"'])
    assert.ok(policyError(s), s);
  for (const c of cases) assert.equal(policyError(c.reference), null, c.id);
});

test("a tool call that finishes after a run is stopped publishes nothing", async () => {
  const c = cases.find((x) => x.id === "voltmeter")!, events: RunEvent[] = [];
  let late: Promise<unknown> | undefined;
  await repair(c, (e) => events.push(e), async (spec) => ({
    async ask() { late = spec.call("run_checks", {}); throw new Stop("stopped"); },
    async close() {},
  }));
  await late;
  assert.equal(events.at(-1)!.type, "end");
});
