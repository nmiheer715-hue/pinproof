// Runs a compiled sketch on a simulated ATmega328P and records what its pins do.
import {
  adcConfig, AVRADC, avrInstruction, AVRIOPort, AVRTimer, AVRTWI, AVRUSART, CPU, PinState,
  portBConfig, portCConfig, portDConfig, timer0Config, timer1Config, timer2Config, twiConfig, usart0Config,
} from "avr8js";
import type { Build } from "./compile.ts";

export const HZ = 16_000_000;
const CYCLES_PER_MS = HZ / 1000;
const MAX_EDGES = 20_000;

export type Stimulus =
  | { at_ms: number; type: "pin"; pin: number; level: 0 | 1 }
  | { at_ms: number; type: "analog"; channel: number; volts: number }
  | { at_ms: number; type: "serial"; text: string }
  /** Sets the reading of the TMP102 sensor at I2C address 0x48. */
  | { at_ms: number; type: "tmp102"; celsius: number };

export interface Scenario {
  duration_ms: number;
  /** Starts the board's millis() clock here, so long-uptime bugs show up in seconds. */
  clock_offset_ms?: number;
  stimuli?: Stimulus[];
}

export interface Edge { ms: number; level: 0 | 1 }

export class Trace {
  readonly pins = new Map<number, Edge[]>();
  readonly bytes: { ms: number; byte: number }[] = [];
  truncated = false;
  readonly durationMs: number;
  constructor(durationMs: number) { this.durationMs = durationMs; }

  edges(pin: number, from = 0, to = Infinity): Edge[] {
    return (this.pins.get(pin) ?? []).filter((e) => e.ms >= from && e.ms < to);
  }
  level(pin: number, ms: number): 0 | 1 | null {
    return (this.pins.get(pin) ?? []).findLast((e) => e.ms <= ms)?.level ?? null;
  }
  get serial(): string { return String.fromCharCode(...this.bytes.map((b) => b.byte)); }
  /** Complete lines, each stamped with the time its last byte was sent. */
  lines(): { ms: number; text: string }[] {
    const out: { ms: number; text: string }[] = [];
    let text = "";
    for (const { ms, byte } of this.bytes) {
      if (byte === 10) { out.push({ ms, text: text.trim() }); text = ""; }
      else text += String.fromCharCode(byte);
    }
    return out;
  }
}

function loadHex(hex: string, target: Uint8Array) {
  for (const line of hex.split(/\r?\n/)) {
    if (line[0] !== ":" || line.slice(7, 9) !== "00") continue;
    const n = parseInt(line.slice(1, 3), 16), addr = parseInt(line.slice(3, 7), 16);
    for (let i = 0; i < n; i++) target[addr + i] = parseInt(line.slice(9 + i * 2, 11 + i * 2), 16);
  }
}

function tmp102Bytes(celsius: number): [number, number] {
  const raw = (Math.round(celsius / 0.0625) << 4) & 0xffff;
  return [raw >> 8, raw & 0xff];
}

/**
 * avr8js 0.21 forgets a received byte if the firmware writes UCSR0A or UCSR0B before reading it, which the Arduino
 * core does whenever it prints. On the real chip the receive flag is read-only, so the byte survives. This restores it.
 */
function keepUnreadBytes(cpu: CPU, usart: AVRUSART): (byte: number) => void {
  const { UCSRA, UCSRB, UDR } = usart0Config;
  const flag = { address: usart0Config.rxCompleteInterrupt, flagRegister: UCSRA, flagMask: 0x80, enableRegister: UCSRB, enableMask: 0x80, constant: true };
  let unread = false;
  const read = cpu.readHooks[UDR]!;
  cpu.readHooks[UDR] = (addr) => { unread = false; return read(addr); };
  for (const reg of [UCSRA, UCSRB]) {
    const write = cpu.writeHooks[reg]!;
    cpu.writeHooks[reg] = (value, old, addr, mask) => {
      const handled = write(value, old, addr, mask);
      if (unread && usart.rxEnable) cpu.setInterruptFlag(flag);
      return handled;
    };
  }
  return (byte) => { if (usart.rxEnable) { unread = true; usart.writeByte(byte, true); } };
}

export async function simulate(build: Build, scenario: Scenario): Promise<Trace> {
  if (!build.hex || !build.symbols) throw new Error("build has no firmware image");
  const program = new Uint16Array(0x4000);
  loadHex(build.hex, new Uint8Array(program.buffer));
  const cpu = new CPU(program);
  for (const t of [timer0Config, timer1Config, timer2Config]) new AVRTimer(cpu, t);
  const ports = [
    { port: new AVRIOPort(cpu, portDConfig), first: 0, count: 8 },
    { port: new AVRIOPort(cpu, portBConfig), first: 8, count: 6 },
    { port: new AVRIOPort(cpu, portCConfig), first: 14, count: 6 },
  ];
  const usart = new AVRUSART(cpu, usart0Config, HZ);
  const adc = new AVRADC(cpu, adcConfig);
  const twi = new AVRTWI(cpu, twiConfig, HZ);
  const receive = keepUnreadBytes(cpu, usart);
  const trace = new Trace(scenario.duration_ms);
  const now = () => cpu.cycles / CYCLES_PER_MS;

  let edgeCount = 0;
  for (const { port, first, count } of ports) {
    port.addListener(() => {
      for (let i = 0; i < count; i++) {
        const s = port.pinState(i);
        if (s !== PinState.High && s !== PinState.Low) continue;
        const level = s === PinState.High ? 1 : 0;
        let list = trace.pins.get(first + i);
        if (!list) trace.pins.set(first + i, (list = []));
        if (list.at(-1)?.level === level) continue;
        if (++edgeCount > MAX_EDGES) { trace.truncated = true; continue; }
        list.push({ ms: now(), level });
      }
    });
  }
  usart.onByteTransmit = (byte) => { if (trace.bytes.length < 20_000) trace.bytes.push({ ms: now(), byte }); };

  let sensor: [number, number] = tmp102Bytes(25), index = 0;
  twi.eventHandler = {
    start: () => twi.completeStart(),
    stop: () => twi.completeStop(),
    connectToSlave: (addr) => { index = 0; twi.completeConnect(addr === 0x48); },
    writeByte: () => twi.completeWrite(true),
    readByte: () => twi.completeRead(sensor[index++ % 2]!),
  };

  const queue: { cycle: number; run: () => void }[] = [];
  let serialFree = 0;
  for (const s of (scenario.stimuli ?? []).toSorted((a, b) => a.at_ms - b.at_ms)) {
    const at = (ms: number, run: () => void) => queue.push({ cycle: ms * CYCLES_PER_MS, run });
    if (s.type === "pin") {
      const p = ports.find((p) => s.pin >= p.first && s.pin < p.first + p.count);
      if (p) at(s.at_ms, () => p.port.setPin(s.pin - p.first, s.level === 1));
    } else if (s.type === "analog") at(s.at_ms, () => { adc.channelValues[s.channel] = s.volts; });
    else if (s.type === "tmp102") at(s.at_ms, () => { sensor = tmp102Bytes(s.celsius); });
    else {
      serialFree = Math.max(serialFree, s.at_ms);
      for (const ch of s.text) { // paced like a 9600 baud line
        at(serialFree, () => receive(ch.charCodeAt(0) & 0xff));
        serialFree += 1.05;
      }
    }
  }
  queue.sort((a, b) => a.cycle - b.cycle);

  const setup = build.symbols.get("setup")! >> 1;
  let warp = scenario.clock_offset_ms ?? 0;
  const poke = (symbol: string, value: number) => {
    const a = build.symbols!.get(symbol);
    if (a !== undefined) cpu.dataView.setUint32(a & 0xffff, value >>> 0, true);
  };
  const end = scenario.duration_ms * CYCLES_PER_MS;
  let next = 0, breath = 2_000_000;
  while (cpu.cycles < end) {
    while (next < queue.length && queue[next]!.cycle <= cpu.cycles) queue[next++]!.run();
    if (warp && cpu.pc === setup) {
      poke("timer0_millis", warp);
      poke("timer0_overflow_count", Math.floor((warp * 1000) / 1024));
      warp = 0;
    }
    avrInstruction(cpu);
    cpu.tick();
    if (cpu.cycles > breath) { breath += 8_000_000; await new Promise((r) => setImmediate(r)); }
  }
  return trace;
}

const PIN_NAME = (p: number) => (p < 14 ? `D${p}` : `A${p - 14}`);

/** Compact text evidence for an agent: pin timing plus the serial log. */
export function describe(trace: Trace): string {
  const out = [`simulated ${trace.durationMs} ms${trace.truncated ? " (edge log truncated: a pin is toggling very fast)" : ""}`];
  for (const [pin, edges] of [...trace.pins].sort((a, b) => a[0] - b[0])) {
    if (pin === 1) continue; // UART TX
    const shown = edges.slice(0, 24).map((e) => `${e.ms.toFixed(2)}:${e.level ? "HIGH" : "LOW"}`).join(" ");
    const tail = edges.length > 24 ? ` ... last at ${edges.at(-1)!.ms.toFixed(2)}:${edges.at(-1)!.level ? "HIGH" : "LOW"}` : "";
    out.push(`${PIN_NAME(pin)}: ${edges.length} level changes | ${shown}${tail}`);
  }
  const lines = trace.lines();
  out.push(`serial (${lines.length} complete lines):`);
  out.push(...lines.slice(0, 40).map((l) => `  ${l.ms.toFixed(1)} ms  ${JSON.stringify(l.text)}`));
  if (lines.length > 40) out.push(`  ... ${lines.length - 40} more, last ${JSON.stringify(lines.at(-1)!.text)}`);
  return out.join("\n").slice(0, 6000);
}
