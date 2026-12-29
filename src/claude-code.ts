// Runs an agent through a local, signed-in Claude Code instead of the API. It uses your personal
// sign-in, so it is only wired to the local benchmark command, never to the web server.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { ModelError, Stop, type Agent, type AgentSpec } from "./agent.ts";

/** Only what Claude Code needs to start and find its sign-in. No API key, so nothing is billed to one. */
export const cleanEnv = () => Object.fromEntries(
  ["PATH", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "SystemRoot", "ComSpec", "TEMP", "TMP", "TMPDIR", "USER", "USERNAME", "LANG"]
    .flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));

const PREFIX = "mcp__pinproof__";

/** A tiny MCP server on localhost, so tool calls run in this process with this repair's state. */
export async function toolServer(spec: AgentSpec, onDone: (value: unknown) => void) {
  const token = randomBytes(24).toString("hex");
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end();
    if (req.method !== "POST") return void res.writeHead(405).end();
    try {
      let body = "";
      for await (const chunk of req) if ((body += chunk).length > 200_000) return void res.writeHead(413).end();
      const { id, method, params } = JSON.parse(body);
      if (id === undefined) return void res.writeHead(202).end();
      const reply = (x: object) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, ...x }));
      if (method === "initialize") return reply({ result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "pinproof", version: "0.1.0" } } });
      if (method === "ping") return reply({ result: {} });
      if (method === "tools/list") return reply({ result: { tools: spec.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema })) } });
      if (method === "tools/call") {
        const r = await spec.call(params.name, params.arguments ?? {});
        if (r.done !== undefined) onDone(r.done);
        return reply({ result: { content: [{ type: "text", text: r.result }], isError: r.error } });
      }
      reply({ error: { code: -32601, message: "method not found" } });
    } catch (e) { console.error(e); if (!res.headersSent) res.writeHead(400).end(); }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, token, close: () => { server.closeAllConnections(); server.close(); } };
}

export async function claudeCodeAgent(spec: AgentSpec): Promise<Agent> {
  let done: unknown, turns = 0, settle: { resolve: () => void; reject: (e: Error) => void } | undefined, failure: Error | undefined;
  const tools = await toolServer(spec, (v) => { done = v; });
  // An empty folder, no built-in tools and no user settings: the agent cannot see this project or its hidden checks.
  const cwd = await mkdtemp(path.join(tmpdir(), "pinproof-agent-"));
  const child = spawn(process.env.CLAUDE_BIN ?? "claude", [
    "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json", "--no-session-persistence",
    "--model", spec.model, "--effort", "medium", "--system-prompt", spec.system,
    "--tools", "", "--disable-slash-commands", "--setting-sources", "", "--strict-mcp-config",
    "--mcp-config", JSON.stringify({ mcpServers: { pinproof: { type: "http", url: tools.url, headers: { Authorization: "Bearer ${PINPROOF_TOOL_TOKEN}" } } } }),
    "--permission-mode", "dontAsk", "--allowedTools", ...spec.tools.map((t) => PREFIX + t.name),
  ], { cwd, env: { ...cleanEnv(), PINPROOF_TOOL_TOKEN: tools.token }, windowsHide: true });

  const fail = (e: Error) => { failure ??= e; settle?.reject(failure); child.kill(); };
  let stderr = "", spent = 0;
  child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
  child.stdin.on("error", () => {});
  child.on("error", (e) => fail(new ModelError(`could not start Claude Code: ${e.message}`)));
  child.on("close", (code) => { if (stderr) console.error(stderr); fail(new ModelError(`Claude Code exited early (${code})`)); });
  const watchdog = setInterval(() => { try { spec.guard(); } catch (e) { fail(e as Error); } }, 1000);

  const seen = new Set<string>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m.type === "system" && m.subtype === "init") {
      const extra = (m.tools ?? []).filter((t: string) => !t.startsWith(PREFIX));
      const missing = spec.tools.filter((t) => !(m.tools ?? []).includes(PREFIX + t.name));
      if (extra.length || missing.length) fail(new ModelError(`Claude Code started with the wrong tools (extra: ${extra.join() || "none"}, missing: ${missing.map((t) => t.name).join() || "none"})`));
      else if (m.apiKeySource && m.apiKeySource !== "none") fail(new ModelError("Claude Code is using an API key, not your plan"));
    } else if (m.type === "assistant") {
      if (!seen.has(m.message.id)) { seen.add(m.message.id); if (++turns > spec.maxTurns) return fail(new Stop(`${spec.role} used all ${spec.maxTurns} turns`)); }
      for (const b of m.message.content) {
        const text = b.type === "text" ? b.text : b.type === "thinking" ? b.thinking : "";
        if (text?.trim()) spec.note(text.trim());
      }
    } else if (m.type === "result") {
      const u = m.usage ?? {}, total = m.total_cost_usd ?? 0;
      // total_cost_usd counts from the start of the process; token usage is per prompt.
      spec.spend({ input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 }, total - spent);
      spent = total;
      if (m.is_error) fail(new ModelError(String(m.result ?? m.subtype).slice(0, 300)));
      else settle?.resolve();
    }
  });

  return {
    async ask(prompt) {
      done = undefined; turns = 0;
      for (let nudges = 0; nudges < 3; nudges++) {
        if (failure) throw failure;
        await new Promise<void>((resolve, reject) => {
          settle = { resolve, reject };
          child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: prompt } }) + "\n");
        });
        if (done !== undefined) return done;
        prompt = `Continue, and finish by calling ${spec.finish}.`;
      }
      throw new Stop(`${spec.role} never called ${spec.finish}`);
    },
    async close() {
      clearInterval(watchdog);
      const gone = child.exitCode !== null || child.pid === undefined ? Promise.resolve() : new Promise((r) => child.once("close", r));
      failure ??= new Stop("closed"); settle = undefined;
      child.kill();
      tools.close();
      await gone;
      await rm(cwd, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    },
  };
}
