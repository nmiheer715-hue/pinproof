// Runs simulations on worker threads so they go in parallel and never block the server.
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import type { Build } from "./compile.ts";
import { Trace, type Scenario } from "./sim.ts";

const SIZE = Math.max(1, Math.min(6, Math.floor(availableParallelism() / 2)));
const idle: Worker[] = [];
const waiting: ((w: Worker) => void)[] = [];
let alive = 0;

function acquire(): Promise<Worker> {
  const w = idle.pop();
  if (w) return Promise.resolve(w);
  if (alive < SIZE) {
    alive++;
    return Promise.resolve(new Worker(new URL("./sim-worker.ts", import.meta.url)));
  }
  return new Promise((r) => waiting.push(r));
}
function release(w: Worker) {
  const next = waiting.shift();
  if (next) next(w);
  else { w.unref(); idle.push(w); }
}

export async function simulateInPool(build: Build, scenario: Scenario): Promise<Trace> {
  const w = await acquire();
  w.ref();
  try {
    const msg = await new Promise<{ trace?: Trace; error?: string }>((resolve, reject) => {
      w.removeAllListeners("message").removeAllListeners("error");
      w.once("message", resolve).once("error", reject);
      w.postMessage({ build: { ok: true, log: "", hex: build.hex, symbols: build.symbols }, scenario });
    });
    if (!msg.trace) throw new Error(msg.error);
    return Object.assign(new Trace(msg.trace.durationMs), msg.trace); // structured clone drops methods
  } finally { release(w); }
}
