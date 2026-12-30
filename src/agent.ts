// The repair loop: a Repairer edits, a Skeptic attacks, and a gate neither can touch decides.
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { runChecks, type Case, type CheckResult } from "./checks.ts";
import { compile, type Build } from "./compile.ts";
import { simulateInPool } from "./pool.ts";
import { describe, type Trace } from "./sim.ts";

export const MODEL = process.env.PINPROOF_MODEL ?? "claude-opus-5-6";
// USD per million tokens, list prices for claude-opus-5-6. Override both when changing the model.
const PRICE = {
  input: Number(process.env.PINPROOF_PRICE_INPUT ?? 4), output: Number(process.env.PINPROOF_PRICE_OUTPUT ?? 20),
  cacheWrite: Number(process.env.PINPROOF_PRICE_INPUT ?? 4) * 1.25, cacheRead: Number(process.env.PINPROOF_PRICE_CACHE_READ ?? 0.2),
};
export const LIMITS = { turns: 24, skepticTurns: 10, rounds: 2, usd: Number(process.env.PINPROOF_RUN_USD ?? 1), minutes: 10 };

export interface Wave { label: string; from: number; to: number; offsetMs: number; start: 0 | 1; edges: [number, 0 | 1][] }
export type RunEvent =
  | { type: "start"; caseId: string; model: string }
  | { type: "baseline"; ok: boolean; log: string; checks: PublicCheck[] }
  | { type: "role"; role: "repairer" | "skeptic"; round: number }
  | { type: "note"; role: string; text: string }
  | { type: "tool"; role: string; name: string; input: unknown; result: string; error: boolean }
  | { type: "source"; source: string }
  | { type: "skeptic"; accepted: boolean; finding: string }
  | { type: "gate"; compiled: boolean; visible: PublicCheck[]; hidden: { passed: number; total: number }; /** Hidden checks passed by the first submission, when the Skeptic sent it back. */ firstHidden?: number }
  | { type: "end"; status: "fixed" | "not_fixed" | "error"; reason: string; rootCause: string; usd: number; ms: number; tokens: Usage; before: Wave[]; after: Wave[] };
export interface PublicCheck { name: string; pass: boolean; observed: string }
export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }

const StimulusSchema = z.discriminatedUnion("type", [
  z.object({ at_ms: z.number().min(0), type: z.literal("pin"), pin: z.number().int().min(0).max(19), level: z.union([z.literal(0), z.literal(1)]) }),
  z.object({ at_ms: z.number().min(0), type: z.literal("analog"), channel: z.number().int().min(0).max(5), volts: z.number().min(0).max(5) }),
  z.object({ at_ms: z.number().min(0), type: z.literal("serial"), text: z.string().max(500) }),
  z.object({ at_ms: z.number().min(0), type: z.literal("tmp102"), celsius: z.number().min(-55).max(150) }),
]);
const SCHEMAS = {
  simulate: z.object({
    duration_ms: z.number().min(1).max(5000).describe("Simulated milliseconds to run."),
    clock_offset_ms: z.number().int().min(0).max(4294967295).optional().describe("Value millis() starts from when setup() runs. Use it to test long uptimes without waiting."),
    stimuli: z.array(StimulusSchema).max(200).describe("Timed bench inputs, added to the resting bench state. pin drives a digital input; analog sets A0-A5; serial sends one byte per character (\\u0000 to \\u00ff), about 1 ms apart; tmp102 sets the I2C sensor."),
  }),
  edit: z.object({ old_text: z.string().min(1).describe("Exact text that occurs once in the current sketch."), new_text: z.string() }),
  run_checks: z.object({}),
  submit: z.object({ root_cause: z.string().min(1).describe("The cause in one or two plain sentences."), evidence: z.string().min(1).describe("The simulator observation that proves it.") }),
  report: z.object({ accept: z.boolean(), finding: z.string().min(1).describe("If rejecting: the scenario, what the spec requires, and what the board did. If accepting: what you tried.") }),
};
const DESCRIPTIONS: Record<keyof typeof SCHEMAS, string> = {
  simulate: "Compile the current sketch and run it on a simulated Arduino Uno. Returns compiler output, pin level changes with timestamps, and the serial log.",
  edit: "Replace one exact piece of the sketch. Returns the compiler output for the new version.",
  run_checks: "Run the acceptance checks you are allowed to see against the current sketch.",
  submit: "Hand in the current sketch once it compiles, the visible checks pass, and you believe it meets the whole spec.",
  report: "Give your verdict on the proposed fix.",
};
const toolset = (...names: (keyof typeof SCHEMAS)[]): Anthropic.Tool[] => names.map((name) => ({
  name, description: DESCRIPTIONS[name], eager_input_streaming: true,
  input_schema: z.toJSONSchema(SCHEMAS[name]) as Anthropic.Tool.InputSchema,
}));

const REPAIRER = `You repair Arduino Uno firmware. You have a bug report, a spec, and a simulated board.

Reproduce the problem on the board before you edit, so the root cause rests on something you observed. A sketch that does not compile is its own reproduction. Then make the smallest change that meets the spec and keep the author's structure and naming. Fix the cause: the spec describes behaviour for all inputs, and the sketch is also judged on scenarios you are not shown, so special-casing the visible checks will fail.

Only standard Arduino headers and Wire are available, without inline assembler. Before each tool call, say in one short sentence what you expect to learn. Finish by calling submit.`;
const SKEPTIC = `You review a proposed firmware fix by trying to break it on a simulated board. You did not write it and you cannot edit it.

Read the spec closely, then simulate the situations most likely to expose a wrong or partial fix: boundary values, long uptime, repeated or overlapping inputs, and behaviour the change might have disturbed. Reject only for a violation of the spec that you saw in a simulation or can prove from the code. Style is not grounds for rejection. Bench inputs outside what the spec allows are not grounds either. Before each tool call, say in one short sentence what you are testing. Finish by calling report.`;

export const publicChecks = (r: CheckResult[]): PublicCheck[] => r.map(({ name, pass, observed }) => ({ name, pass, observed }));
export function waves(results: CheckResult[], c: Case): Wave[] {
  return results.map((r) => {
    const [from, to] = c.zoom ?? [0, r.trace.durationMs];
    return { label: r.name, from, to, offsetMs: r.clockOffsetMs, start: r.trace.level(c.probe, from) ?? 0, edges: thin(probeEdges(r.trace, c.probe).filter(([ms]) => ms > from && ms <= to), from, to) };
  });
}
/** For serial-only cases (pin 1) each printed line becomes a tick. */
const probeEdges = (t: Trace, pin: number): [number, 0 | 1][] =>
  pin === 1 ? t.lines().flatMap((l) => [[l.ms - 6, 1], [l.ms, 0]] as [number, 0 | 1][]) : t.edges(pin).map((e) => [e.ms, e.level]);
/** Keeps a very fast signal drawable: at most one up and one down per 1/600 of the window. */
function thin(edges: [number, 0 | 1][], from: number, to: number): [number, 0 | 1][] {
  const seen = new Set<string>();
  return edges.length <= 1200 ? edges : edges.filter(([ms, l]) => {
    const key = `${Math.floor(((ms - from) / (to - from)) * 600)}:${l}`;
    return !seen.has(key) && seen.add(key);
  });
}

export class Stop extends Error {}
/** The model could not be reached or refused to run. The message is safe to show. */
export class ModelError extends Error {}

export interface AgentSpec {
  role: "repairer" | "skeptic";
  model: string;
  system: string;
  tools: Anthropic.Tool[];
  finish: "submit" | "report";
  maxTurns: number;
  call(name: string, input: unknown): Promise<{ result: string; error: boolean; done?: unknown }>;
  note(text: string): void;
  /** usd is given when the runner already knows the cost. */
  spend(u: Usage, usd?: number): void;
  /** Throws when the run must stop. */
  guard(): void;
  signal?: AbortSignal;
}
/** One conversation. ask() runs until the agent calls its finishing tool, and returns that call's input. */
export interface Agent { ask(prompt: string): Promise<any>; close(): Promise<void> }
export type Runner = (spec: AgentSpec) => Promise<Agent>;

export const apiRunner = (client = new Anthropic()): Runner => async (spec) => {
  const messages: Anthropic.MessageParam[] = [];
  return {
    async close() {},
    async ask(prompt) {
      messages.push({ role: "user", content: prompt });
      let badStreams = 0;
      for (let turn = 0; turn < spec.maxTurns; turn++) {
        spec.guard();
        let msg: Anthropic.Message;
        try {
          msg = await client.messages.stream({
            model: spec.model, max_tokens: 32_000, system: spec.system, tools: spec.tools, messages,
            output_config: { effort: "medium" }, cache_control: { type: "ephemeral" },
            thinking: { type: "adaptive", display: "summarized" },
          }, { signal: spec.signal }).finalMessage();
          badStreams = 0;
        } catch (e) {
          if (e instanceof Anthropic.APIError || badStreams++ >= 2) throw e;
          continue; // unparseable tool input or a dropped stream: ask again
        }
        spec.spend({ input: msg.usage.input_tokens, output: msg.usage.output_tokens, cacheRead: msg.usage.cache_read_input_tokens ?? 0, cacheWrite: msg.usage.cache_creation_input_tokens ?? 0 });
        for (const b of msg.content) {
          const text = b.type === "text" ? b.text : b.type === "thinking" ? b.thinking : "";
          if (text.trim()) spec.note(text.trim());
        }
        messages.push({ role: "assistant", content: msg.content });
        if (msg.stop_reason === "end_turn") {
          messages.push({ role: "user", content: `Continue, and finish by calling ${spec.finish}.` });
          continue;
        }
        if (msg.stop_reason !== "tool_use") throw new Stop(`model stopped: ${msg.stop_reason}`);
        const results: Anthropic.ToolResultBlockParam[] = [];
        let done: unknown;
        for (const call of msg.content) {
          if (call.type !== "tool_use") continue;
          const r = await spec.call(call.name, call.input);
          done ??= r.done;
          results.push({ type: "tool_result", tool_use_id: call.id, content: r.result, is_error: r.error });
        }
        messages.push({ role: "user", content: results });
        if (done !== undefined) return done;
      }
      throw new Stop(`${spec.role} used all ${spec.maxTurns} turns`);
    },
  };
};

export async function repair(c: Case, publish: (e: RunEvent) => void, runner: Runner = apiRunner(), signal?: AbortSignal): Promise<void> {
  const started = Date.now();
  let ended = false;
  // A tool call can still be finishing when a run is stopped, so nothing is published after "end".
  const emit = (e: RunEvent) => { if (!ended) { ended = e.type === "end"; publish(e); } };
  let tick = Date.now(), slept = false;
  const awake = () => { slept ||= Date.now() - tick > 60_000; tick = Date.now(); };
  const heartbeat = setInterval(awake, 5000);
  const tokens: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let cost = 0;
  const usd = () => cost;
  const agents: Agent[] = [];
  let source = c.buggy, firstSubmission: string | undefined, rootCause = "", before: Wave[] = [], after: Wave[] = [];
  const builds = new Map<string, Promise<Build>>();
  const build = () => { let b = builds.get(source); if (!b) builds.set(source, (b = compile(source))); return b; };
  const end = (status: "fixed" | "not_fixed" | "error", reason: string) =>
    emit({ type: "end", status, reason, rootCause, usd: usd(), ms: Date.now() - started, tokens, before, after });

  const tools = {
    async simulate(input: z.infer<typeof SCHEMAS.simulate>) {
      const b = await build();
      if (!b.ok) return `does not compile:\n${b.log}`;
      return describe(await simulateInPool(b, { ...input, stimuli: [...c.bench, ...input.stimuli] }));
    },
    async edit({ old_text, new_text }: z.infer<typeof SCHEMAS.edit>) {
      const n = source.split(old_text).length - 1;
      if (n !== 1) throw new Error(`old_text occurs ${n} times, it must occur exactly once`);
      source = source.replace(old_text, () => new_text);
      emit({ type: "source", source });
      const b = await build();
      return b.ok ? `compiles${b.log ? ` with warnings:\n${b.log}` : ", no warnings"}` : `does not compile:\n${b.log}`;
    },
    async run_checks() {
      const b = await build();
      if (!b.ok) return `does not compile:\n${b.log}`;
      return (await runChecks(b, c, c.visible)).map((r) => `${r.pass ? "PASS" : "FAIL"} ${r.name}: ${r.observed}`).join("\n");
    },
  };

  async function open(role: "repairer" | "skeptic"): Promise<Agent> {
    const finish = role === "repairer" ? "submit" : "report";
    const defs = role === "repairer" ? toolset("simulate", "edit", "run_checks", "submit") : toolset("simulate", "report");
    const agent = await runner({
      role, finish, signal, model: MODEL, tools: defs, system: role === "repairer" ? REPAIRER : SKEPTIC,
      maxTurns: role === "repairer" ? LIMITS.turns : LIMITS.skepticTurns,
      note: (text) => emit({ type: "note", role, text }),
      spend(u, known) {
        for (const k of Object.keys(tokens) as (keyof Usage)[]) tokens[k] += u[k];
        cost += known ?? (u.input * PRICE.input + u.output * PRICE.output + u.cacheRead * PRICE.cacheRead + u.cacheWrite * PRICE.cacheWrite) / 1e6;
      },
      guard() {
        if (signal?.aborted) throw new Stop("cancelled");
        awake();
        if (slept) throw new ModelError("interrupted: the computer went to sleep during the run");
        if (usd() >= LIMITS.usd) throw new Stop(`hit the $${LIMITS.usd} budget`);
        if (Date.now() - started > LIMITS.minutes * 60_000) throw new Stop(`hit the ${LIMITS.minutes} minute limit`);
      },
      async call(name, input) {
        let result: string, error = false, done: unknown;
        try {
          if (!defs.some((d) => d.name === name)) throw new Error("no such tool");
          const parsed = SCHEMAS[name as keyof typeof SCHEMAS].safeParse(input);
          if (!parsed.success) throw new Error(`invalid input: ${z.prettifyError(parsed.error)}`);
          if (name === finish) {
            if (finish === "submit") {
              const status = await tools.run_checks();
              if (/^FAIL|does not compile/m.test(status)) throw new Error(`not accepted yet:\n${status}`);
            }
            done = parsed.data;
            result = "received";
          } else result = await tools[name as keyof typeof tools](parsed.data as never);
        } catch (e) { result = (e as Error).message; error = true; }
        emit({ type: "tool", role, name, input, result, error });
        return { result, error, done };
      },
    });
    agents.push(agent);
    return agent;
  }

  try {
    emit({ type: "start", caseId: c.id, model: MODEL });
    const first = await build();
    const baseline = first.ok ? await runChecks(first, c, c.visible) : [];
    before = waves(baseline, c);
    emit({ type: "baseline", ok: first.ok, log: first.log, checks: publicChecks(baseline) });

    const brief = `<report>\n${c.report}\n</report>\n<spec>\n${c.spec}\n</spec>\n<wiring>\n${c.wiring}\n</wiring>`;
    const repairer = await open("repairer");
    let next = `${brief}\n<sketch>\n${c.buggy}</sketch>`;
    for (let round = 1; round <= LIMITS.rounds; round++) {
      emit({ type: "role", role: "repairer", round });
      rootCause = (await repairer.ask(next)).root_cause;
      firstSubmission ??= source;
      emit({ type: "role", role: "skeptic", round });
      const review: { accept: boolean; finding: string } = await (await open("skeptic")).ask(`${brief}\n<original_sketch>\n${c.buggy}</original_sketch>\n<proposed_sketch>\n${source}</proposed_sketch>`);
      emit({ type: "skeptic", accepted: review.accept, finding: review.finding });
      if (review.accept) break;
      next = `An independent reviewer rejected this fix after testing it:\n<finding>\n${review.finding}\n</finding>\nCheck the finding on the board. Correct the sketch if the spec is violated, then submit again.`;
    }

    // The gate rebuilds from source and runs the hidden checks once. Its result never goes back to an agent.
    const last = await compile(source);
    const visible = last.ok ? await runChecks(last, c, c.visible) : [];
    const hidden = last.ok ? await runChecks(last, c, c.hidden) : [];
    after = waves(visible, c);
    const passed = hidden.filter((r) => r.pass).length;
    // Measures the Skeptic: would the fix it rejected have passed?
    let firstHidden: number | undefined;
    if (firstSubmission !== undefined && firstSubmission !== source) {
      const b = await compile(firstSubmission);
      firstHidden = b.ok ? (await runChecks(b, c, c.hidden)).filter((r) => r.pass).length : 0;
    }
    emit({ type: "gate", compiled: last.ok, visible: publicChecks(visible), hidden: { passed, total: c.hidden.length }, firstHidden });
    const ok = last.ok && visible.every((r) => r.pass) && passed === c.hidden.length;
    end(ok ? "fixed" : "not_fixed", ok ? "passed every visible and hidden check" : `passed ${passed} of ${c.hidden.length} hidden checks`);
  } catch (e) {
    if (e instanceof Stop) end("not_fixed", e.message);
    else if (e instanceof ModelError) end("error", e.message);
    else {
      console.error(e);
      end("error", e instanceof Anthropic.AuthenticationError ? "the model credentials were rejected" : e instanceof Anthropic.RateLimitError ? "the model is rate limited, try again later" : e instanceof Anthropic.APIError ? `model API error ${e.status ?? "(connection)"}` : "internal error");
    }
  } finally {
    clearInterval(heartbeat);
    await Promise.all(agents.map((x) => x.close()));
  }
}
