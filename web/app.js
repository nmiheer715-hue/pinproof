// Everything from the agents is untrusted text, so it only ever enters the page through textContent.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const svg = (tag, attrs, text) => { const n = document.createElementNS("http://www.w3.org/2000/svg", tag); for (const k in attrs) n.setAttribute(k, attrs[k]); if (text != null) n.textContent = text; return n; };
const pinName = (p) => (p === 1 ? "Serial output, one tick per line" : `Pin D${p}`);
const WRAP = 2 ** 32;

let meta, current, view = 0, token = 0;
let state = {}; // { before, after, checks, afterChecks, buildLog, source }

async function get(url) {
  const r = await fetch(url);
  const body = await r.json();
  if (!r.ok) throw new Error(body.error);
  return body;
}

function timeLabel(w, ms) {
  if (w.offsetMs) return `day ${((w.offsetMs + ms) / 86_400_000).toFixed(5)}`;
  return w.to - w.from < 5 ? `${ms.toFixed(2)} ms` : `${Math.round(ms)} ms`;
}
function wavePath(w, top, W) {
  const x = (ms) => ((ms - w.from) / (w.to - w.from)) * W, y = (l) => top + (l ? 0 : 56);
  let d = `M0 ${y(w.start)}`;
  for (const [ms, l] of w.edges) d += `H${x(ms).toFixed(2)}V${y(l)}`;
  return d + `H${W}`;
}
function draw() {
  const { before = [], after = [], checks = [], afterChecks = [], buildLog } = state;
  const frames = after.length ? after : before;
  view = Math.min(view, Math.max(0, frames.length - 1));
  $("tabs").replaceChildren(...frames.map((w, i) => {
    const b = el("button", "", w.label);
    b.setAttribute("aria-pressed", String(i === view));
    b.onclick = () => { view = i; draw(); $("tabs").children[i].focus(); };
    return b;
  }));
  $("probe").textContent = pinName(current.probe);
  const screen = $("screen");
  screen.replaceChildren();
  if (buildLog) screen.append(el("pre", "", buildLog));
  const b = before[view], a = after[view], ref = b ?? a;
  if (ref) {
    const h = b && a ? 232 : 130, W = Math.max(280, screen.clientWidth);
    const s = svg("svg", { viewBox: `0 0 ${W} ${h}`, role: "img", "aria-label": `${ref.label}: ${checks[view]?.observed ?? ""} ${afterChecks[view] ? "After repair: " + afterChecks[view].observed : ""}` });
    for (let i = 0; i <= 10; i++) s.append(svg("line", { class: "grid", x1: (i * W) / 10, x2: (i * W) / 10, y1: 0, y2: h - 22 }));
    const roll = WRAP - ref.offsetMs;
    if (ref.offsetMs && roll > ref.from && roll < ref.to) {
      const x = ((roll - ref.from) / (ref.to - ref.from)) * W;
      s.append(svg("line", { class: "wrap", x1: x, x2: x, y1: 0, y2: h - 22 }), svg("text", { x: x + 6, y: h - 27 }, "clock rolls over"));
    }
    let top = 26;
    for (const [w, cls, name] of [[b, "bad", "Before"], [a, "good", "After"]]) {
      if (!w) continue;
      s.append(svg("text", { x: 4, y: top - 9, class: cls + "t" }, name), svg("path", { class: `wave ${cls}`, d: wavePath(w, top, W) }));
      top += 100;
    }
    s.append(svg("text", { x: 0, y: h - 4 }, timeLabel(ref, ref.from)), svg("text", { x: W, y: h - 4, "text-anchor": "end" }, timeLabel(ref, ref.to)));
    screen.append(s);
  }
  const say = (c, when) => (c ? `${when} ${c.pass ? "passes" : "fails"}: ${c.observed}.` : "");
  $("readout").textContent = [say(checks[view], "Before"), say(afterChecks[view], "After")].filter(Boolean).join(" ") || (buildLog ? "The sketch does not compile." : "Loading the board trace…");
}

function drawSource(source) {
  const a = current.source.trimEnd().split("\n"), b = source.trimEnd().split("\n");
  const L = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  for (let i = 0, j = 0; i < a.length || j < b.length; ) {
    if (i < a.length && j < b.length && a[i] === b[j]) { out.push(el("span", "", "  " + a[i++])); j++; }
    else if (i < a.length && (j === b.length || L[i + 1][j] >= L[i][j + 1])) out.push(el("span", "del", "- " + a[i++]));
    else out.push(el("span", "add", "+ " + b[j++]));
  }
  $("sketch").replaceChildren(...out);
  $("codehead").textContent = source === current.source ? "Broken sketch" : "Changes to the sketch";
}

const TOOL = { simulate: "Ran the board", edit: "Edited the sketch", run_checks: "Ran the visible checks", submit: "Submitted a fix", report: "Gave a verdict" };
function log(who, node, cls) {
  const li = el("li", cls);
  li.append(el("span", "who", who), node);
  $("log").append(li);
}
const cap = (s) => s[0].toUpperCase() + s.slice(1);
function apply(e) {
  $("logwrap").hidden = false;
  if (e.type === "baseline") Object.assign(state, { checks: e.checks, buildLog: e.ok ? "" : e.log });
  else if (e.type === "note") log(cap(e.role), el("p", "", e.text));
  else if (e.type === "tool") {
    const d = el("details"), clock = e.input?.clock_offset_ms;
    d.append(el("summary", "", TOOL[e.name] + (clock ? ` with the clock at day ${(clock / 86_400_000).toFixed(1)}` : "") + (e.error ? " (refused)" : "")));
    if (Object.keys(e.input ?? {}).length) d.append(el("pre", "", e.name === "edit" ? `Replace:\n${e.input.old_text}\n\nWith:\n${e.input.new_text}` : JSON.stringify(e.input, null, 1)));
    d.append(el("pre", "", e.result));
    log(cap(e.role), d, e.error ? "err" : "");
  } else if (e.type === "source") drawSource(e.source);
  else if (e.type === "skeptic") log("Skeptic", el("p", "", `${e.accepted ? "Accepted the fix." : "Rejected the fix."} ${e.finding}`));
  else if (e.type === "gate") {
    state.afterChecks = e.visible;
    log("Gate", el("p", "", `Rebuilt from source. ${e.visible.filter((v) => v.pass).length} of ${e.visible.length} visible and ${e.hidden.passed} of ${e.hidden.total} hidden checks passed.`));
  } else if (e.type === "end") {
    Object.assign(state, { before: e.before.length ? e.before : state.before, after: e.after, buildLog: e.after.length ? "" : state.buildLog });
    const v = $("verdict");
    v.className = e.status === "fixed" ? "fixed" : "failed";
    v.replaceChildren(
      el("h3", "", e.status === "fixed" ? "Fixed and proven" : e.status === "error" ? "Run stopped" : "Not fixed"),
      el("p", "", `${cap(e.reason)}.`), ...(e.rootCause ? [el("p", "", `Root cause: ${e.rootCause}`)] : []),
      el("p", "", `${Math.round(e.ms / 1000)} seconds, $${e.usd.toFixed(3)} of model use at API list prices.`));
    v.hidden = false;
    draw();
  }
}
function reset() {
  $("log").replaceChildren(); $("logwrap").hidden = true; $("verdict").hidden = true; $("message").textContent = "";
  Object.assign(state, { after: [], afterChecks: [] });
  drawSource(current.source);
}
addEventListener("resize", () => current && draw());
const setBusy = (b) => { $("run").disabled = $("replay").disabled = b; };

async function select(id, focus) {
  const mine = ++token;
  current = meta.cases.find((c) => c.id === id);
  view = 0; state = {};
  history.replaceState(null, "", `#${id}`);
  for (const b of $("tickets").querySelectorAll("button")) b.setAttribute("aria-current", String(b.dataset.id === id));
  for (const k of ["title", "category", "report", "spec", "wiring"]) $(k).textContent = current[k];
  $("replay").hidden = !current.recorded;
  $("run").hidden = !meta.live; $("codebox").hidden = !(meta.live && meta.needsCode);
  setBusy(false); reset(); draw();
  if (!current.recorded && !meta.live) $("message").textContent = "No recorded repair for this ticket yet. The trace above is the broken firmware on the simulated board.";
  if (focus) $("main").focus();
  try {
    const e = await get(`/api/evidence/${id}`);
    if (mine !== token) return;
    Object.assign(state, { before: e.before, checks: e.checks, buildLog: e.ok ? "" : e.log });
    view = Math.max(0, e.checks.findIndex((c) => !c.pass));
    draw();
  } catch (err) { if (mine === token) $("readout").textContent = `Could not load the trace: ${err.message}`; }
}

$("replay").onclick = async () => {
  const mine = token;
  reset(); setBusy(true);
  try {
    const { events, recordedAt } = await get(`/api/recording/${current.id}`);
    if (mine !== token) return;
    $("message").textContent = `Recorded ${new Date(recordedAt).toLocaleString()}, replayed faster than real time.`;
    const pause = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 450;
    for (const e of events) {
      if (mine !== token) return;
      apply(e);
      if (pause && e.type !== "source") await new Promise((r) => setTimeout(r, pause));
    }
  } catch (err) { if (mine === token) $("message").textContent = err.message; }
  if (mine === token) setBusy(false);
};
$("run").onclick = async () => {
  const mine = token;
  reset(); setBusy(true);
  $("message").textContent = "Repair running. This can take a few minutes.";
  try {
    const r = await fetch(`/api/run/${current.id}`, { method: "POST", headers: { "x-access-code": $("code").value } });
    if (!r.ok) throw new Error((await r.json()).error);
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "", ended = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (mine !== token) { reader.cancel(); return; }
      if (done) break;
      const parts = (buf += value).split("\n");
      buf = parts.pop();
      for (const p of parts) { const e = JSON.parse(p); ended ||= e.type === "end"; apply(e); }
    }
    $("message").textContent = ended ? "" : "The connection dropped before the repair finished.";
  } catch (err) { if (mine === token) $("message").textContent = err.message; }
  if (mine === token) setBusy(false);
};

try {
  meta = await get("/api/cases");
  $("tickets").replaceChildren(...meta.cases.map((c) => {
    const li = el("li"), b = el("button", "", c.title);
    b.dataset.id = c.id;
    b.append(el("small", "", c.category));
    b.onclick = () => select(c.id, true);
    li.append(b);
    return li;
  }));
  select(meta.cases.some((c) => c.id === location.hash.slice(1)) ? location.hash.slice(1) : meta.cases[0].id);
} catch { $("title").textContent = "Could not load the tickets. Reload to try again."; }
