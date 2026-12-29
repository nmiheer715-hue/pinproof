import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSpec } from "../src/agent.ts";
import { cleanEnv, toolServer } from "../src/claude-code.ts";

test("the tool server needs its token, lists tools and reports the finishing call", async () => {
  const done: unknown[] = [];
  const s = await toolServer({
    tools: [{ name: "submit", description: "d", input_schema: { type: "object" } }],
    call: async (name: string, input: unknown) => ({ result: name, error: false, done: input }),
  } as unknown as AgentSpec, (v) => done.push(v));
  const post = (method: string, params: object, token = s.token) => fetch(s.url, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  try {
    assert.equal((await post("tools/list", {}, "wrong")).status, 401);
    assert.equal((await (await post("tools/list", {})).json()).result.tools[0].name, "submit");
    assert.equal((await (await post("tools/call", { name: "submit", arguments: { a: 1 } })).json()).result.isError, false);
    assert.deepEqual(done, [{ a: 1 }]);
  } finally { s.close(); }
});

test("no API key or session token reaches Claude Code", () => {
  process.env.ANTHROPIC_API_KEY = "x"; process.env.CLAUDE_CODE_MESSAGING_TOKEN = "x";
  assert.ok(!Object.keys(cleanEnv()).some((k) => /ANTHROPIC|CLAUDE|TOKEN|KEY/.test(k)));
});
