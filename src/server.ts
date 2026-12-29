import { createServer, type ServerResponse } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cases } from "../cases/index.ts";
import { repair, type RunEvent } from "./agent.ts";
import { evidenceFor } from "./evidence.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNS = path.join(ROOT, "runs");
const LIVE = !!(process.env.ANTHROPIC_API_KEY || process.env.PINPROOF_LIVE);
const CODE = process.env.PINPROOF_ACCESS_CODE ?? "";
const DAILY = Number(process.env.PINPROOF_DAILY_RUNS ?? 20);
const PORT = Number(process.env.PORT ?? 4173);
const HOST = process.env.HOST ?? "localhost";

let day = "", used = 0, busy = false;

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
};
const ASSETS: Record<string, [file: string, type: string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};
const allowed = (given: string) => {
  const a = Buffer.from(given), b = Buffer.from(CODE);
  return !CODE || (a.length === b.length && timingSafeEqual(a, b));
};

const server = createServer(async (req, res) => {
  res.setHeader("content-security-policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const asset = ASSETS[url.pathname];
    if (req.method === "GET" && asset) {
      res.writeHead(200, { "content-type": asset[1], "cache-control": "no-cache" }).end(readFileSync(path.join(ROOT, "web", asset[0])));
      return;
    }
    if (req.method === "GET" && url.pathname === "/healthz") return json(res, 200, { ok: true });
    if (req.method === "GET" && url.pathname === "/api/cases") {
      const recorded = existsSync(RUNS) ? readdirSync(RUNS) : [];
      return json(res, 200, {
        live: LIVE, needsCode: !!CODE,
        cases: cases.map((c) => ({ id: c.id, title: c.title, category: c.category, report: c.report, spec: c.spec, wiring: c.wiring, probe: c.probe, source: c.buggy, hidden: c.hidden.length, recorded: recorded.includes(`${c.id}.json`) })),
      });
    }
    const [, api, kind, id] = url.pathname.split("/");
    const c = api === "api" ? cases.find((x) => x.id === id) : undefined;
    if (!c) return json(res, 404, { error: "not found" });
    if (req.method === "GET" && kind === "evidence") return json(res, 200, await evidenceFor(c));
    if (req.method === "GET" && kind === "recording") {
      const file = path.join(RUNS, `${c.id}.json`);
      return existsSync(file) ? json(res, 200, JSON.parse(readFileSync(file, "utf8"))) : json(res, 404, { error: "no recorded run yet" });
    }
    if (req.method === "POST" && kind === "run") {
      if (!LIVE) return json(res, 503, { error: "Live runs are off on this server." });
      if (!allowed(String(req.headers["x-access-code"] ?? ""))) return json(res, 401, { error: "That access code is not right." });
      const today = new Date().toISOString().slice(0, 10);
      if (day !== today) { day = today; used = 0; }
      if (busy) return json(res, 409, { error: "Another repair is running. Try again in a few minutes." });
      if (used >= DAILY) return json(res, 429, { error: "Today's live runs are used up. Recorded runs still work." });
      busy = true; used++;
      const gone = new AbortController();
      res.on("close", () => gone.abort());
      res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" });
      const events: RunEvent[] = [];
      try {
        await repair(c, (e) => { events.push(e); if (!res.destroyed) res.write(JSON.stringify(e) + "\n"); }, undefined, gone.signal);
        const last = events.at(-1);
        if (process.env.PINPROOF_RECORD && last?.type === "end" && last.status !== "error" && !gone.signal.aborted) {
          await mkdir(RUNS, { recursive: true });
          await writeFile(path.join(RUNS, `${c.id}.json`), JSON.stringify({ recordedAt: new Date().toISOString(), events }));
        }
      } finally { busy = false; }
      res.end();
      return;
    }
    json(res, 405, { error: "method not allowed" });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: "Something went wrong on the server." });
    else res.end();
  }
});
server.listen(PORT, HOST, () => console.log(`PinProof on http://localhost:${PORT}  live runs: ${LIVE ? "on" : "off"}`));
process.on("SIGTERM", () => process.exit(0)); // hosts stop containers this way
