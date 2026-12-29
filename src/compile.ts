// Compiles an Arduino Uno sketch with the real avr-gcc toolchain.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXE = process.platform === "win32" ? ".exe" : "";

export interface Build {
  ok: boolean;
  log: string;
  hex?: string;
  /** Symbol name -> address as reported by avr-nm. */
  symbols?: Map<string, number>;
}

function newest(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  const v = readdirSync(dir).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1);
  return v && path.join(dir, v);
}

function locate() {
  const arduino15 = path.join(process.env.LOCALAPPDATA ?? "", "Arduino15/packages/arduino");
  const gcc = newest(path.join(arduino15, "tools/avr-gcc"));
  const bin = process.env.AVR_BIN ?? (gcc ? path.join(gcc, "bin") : "/usr/bin");
  const core = process.env.ARDUINO_AVR ?? newest(path.join(arduino15, "hardware/avr")) ?? "/opt/ArduinoCore-avr";
  if (!existsSync(path.join(bin, "avr-gcc" + EXE))) throw new Error(`avr-gcc not found in ${bin}; set AVR_BIN`);
  if (!existsSync(path.join(core, "cores/arduino/Arduino.h"))) throw new Error(`Arduino AVR core not found in ${core}; set ARDUINO_AVR`);
  return { bin, core };
}

// The compiler gets a bare environment, so no API key can reach it.
const childEnv = Object.fromEntries(
  ["PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])),
);
const exec = (tool: string, args: string[], cwd: string) =>
  run(path.join(locate().bin, tool + EXE), args, { cwd, env: childEnv, timeout: 60_000, maxBuffer: 4 << 20 });

const FLAGS = ["-Os", "-ffunction-sections", "-fdata-sections", "-mmcu=atmega328p", "-DF_CPU=16000000L", "-DARDUINO=10819", "-DARDUINO_AVR_UNO", "-DARDUINO_ARCH_AVR"];
const CXX = [...FLAGS, "-std=gnu++11", "-fpermissive", "-fno-exceptions", "-fno-threadsafe-statics"];

function includes(core: string) {
  return ["cores/arduino", "variants/standard", "libraries/Wire/src"].map((d) => "-I" + path.join(core, d));
}

let archive: Promise<string> | undefined;
/** Builds the Arduino core and Wire once, then reuses the archive. */
function coreArchive(): Promise<string> {
  return (archive ??= (async () => {
    const { bin, core } = locate();
    const key = createHash("sha256").update(bin + core + FLAGS.join()).digest("hex").slice(0, 12);
    const out = path.join(ROOT, ".cache", `core-${key}.a`);
    if (existsSync(out)) return out;
    await mkdir(path.dirname(out), { recursive: true });
    const work = await mkdtemp(path.join(tmpdir(), "pinproof-core-"));
    const files = ["cores/arduino", "libraries/Wire/src", "libraries/Wire/src/utility"].flatMap((d) =>
      readdirSync(path.join(core, d)).filter((f) => /\.(c|cpp|S)$/.test(f)).map((f) => path.join(core, d, f)));
    const objects = await Promise.all(files.map(async (f, i) => {
      const o = `${i}-${path.basename(f)}.o`;
      const cpp = f.endsWith(".cpp");
      const lang = f.endsWith(".S") ? ["-x", "assembler-with-cpp"] : [];
      await exec(cpp ? "avr-g++" : "avr-gcc", ["-c", "-w", ...(cpp ? CXX : FLAGS), ...includes(core), ...lang, f, "-o", o], work);
      return o;
    }));
    await exec("avr-ar", ["rcs", "core.a", ...objects], work);
    const staged = `${out}.${process.pid}`;
    await writeFile(staged, await readFile(path.join(work, "core.a")));
    await rename(staged, out);
    await rm(work, { recursive: true, force: true });
    return out;
  })().catch((e) => { archive = undefined; throw e; }));
}

const ALLOWED_HEADERS = /^(Arduino|Wire|EEPROM|avr\/\w+|util\/\w+|std\w+|string|math|ctype|limits)\.h$/;

/** Sketches come from a model, so only known headers may be read and no assembler is allowed. */
export function policyError(source: string): string | null {
  if (source.length > 20_000) return "sketch is larger than 20 kB";
  const flat = source.replace(/\\\r?\n/g, "").replace(/\?\?=/g, "#").replace(/%:/g, "#").replace(/\/\*[\s\S]*?\*\//g, " ");
  for (const m of flat.matchAll(/^\s*#\s*(include\w*|import)\s*(.*)$/gm)) {
    const h = /^[<"]([^>"]+)[>"]/.exec(m[2]!.trim())?.[1];
    if (m[1] !== "include" || !h || !ALLOWED_HEADERS.test(h)) return `include not allowed: ${m[2]!.trim()}`;
  }
  if (/\b(__asm__|__asm|asm)\b|\.incbin|__has_include|_Pragma/.test(flat)) return "inline assembler is not allowed";
  return null;
}

export async function compile(source: string): Promise<Build> {
  const bad = policyError(source);
  if (bad) return { ok: false, log: `policy: ${bad}` };
  const lib = await coreArchive();
  const { core } = locate();
  const work = await mkdtemp(path.join(tmpdir(), "pinproof-"));
  try {
    await writeFile(path.join(work, "sketch.cpp"), `#include <Arduino.h>\n#line 1 "sketch.ino"\n${source}\n`);
    let log = "";
    try {
      log += (await exec("avr-g++", ["-c", "-Wall", "-Wextra", "-fno-diagnostics-color", ...CXX, ...includes(core), "sketch.cpp", "-o", "sketch.o"], work)).stderr;
      log += (await exec("avr-gcc", ["-Os", "-mmcu=atmega328p", "-Wl,--gc-sections", "sketch.o", lib, "-lm", "-o", "sketch.elf"], work)).stderr;
    } catch (e) {
      const err = e as { stderr?: string; message: string };
      return { ok: false, log: tidy(log + (err.stderr || err.message), work) };
    }
    await exec("avr-objcopy", ["-O", "ihex", "-R", ".eeprom", "sketch.elf", "sketch.hex"], work);
    const nm = (await exec("avr-nm", ["sketch.elf"], work)).stdout;
    const symbols = new Map(nm.split(/\r?\n/).flatMap((l) => {
      const m = /^([0-9a-f]+) \w (\S+)$/.exec(l);
      return m ? [[m[2]!, parseInt(m[1]!, 16)] as const] : [];
    }));
    return { ok: true, log: tidy(log, work), hex: await readFile(path.join(work, "sketch.hex"), "utf8"), symbols };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

const tidy = (log: string, work: string) => log.replaceAll(work, "").slice(0, 6000);
