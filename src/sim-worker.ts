import { parentPort } from "node:worker_threads";
import { simulate } from "./sim.ts";
parentPort!.on("message", async ({ build, scenario }) => {
  try { parentPort!.postMessage({ trace: await simulate(build, scenario) }); }
  catch (e) { parentPort!.postMessage({ error: String(e) }); }
});
