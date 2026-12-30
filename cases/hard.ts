// Harder tickets: longer sketches, specs with interacting rules, and faults the report does not mention.
// Specs and hidden checks were fixed before any agent ran on them.
import { all, verdict, type Case, type Check, type Verdict } from "../src/checks.ts";
import type { Stimulus, Trace } from "../src/sim.ts";

const WRAP = 2 ** 32;
const say = (at_ms: number, text: string): Stimulus => ({ at_ms, type: "serial", text });
const lines = (t: Trace, want: string[]): Verdict => {
  const got = t.lines().map((l) => l.text);
  return verdict(JSON.stringify(got) === JSON.stringify(want), `serial lines ${JSON.stringify(got.slice(0, 12))}, expected ${JSON.stringify(want)}`);
};

// ---------- stepper ----------
/** Checks every step pulse against the motion rules in the spec, then the final position and messages. */
export function motion(t: Trace, final: number, messages: string[], quietBy: number): Verdict {
  const TOL = 0.04, steps = t.edges(8).filter((e) => e.level === 1).map((e) => ({ ms: e.ms, dir: t.level(9, e.ms) ? 1 : -1 }));
  let pos = 0;
  for (const s of steps) pos += s.dir;
  const bad: string[] = [];
  const runs: number[][] = [];
  steps.forEach((s, i) => {
    const p = steps[i - 1];
    if (!p || s.dir !== p.dir || s.ms - p.ms >= 10) runs.push([]);
    else runs.at(-1)!.push(s.ms - p.ms);
    const turn = t.edges(9, 5).find((e) => Math.abs(e.ms - s.ms) < 1 - TOL);
    if (turn) bad.push(`D9 changed ${Math.abs(turn.ms - s.ms).toFixed(2)} ms from the step at ${s.ms.toFixed(1)} ms`);
  });
  for (const r of runs) {
    if (!r.length) continue;
    if (r[0]! < 4 - TOL) bad.push(`a run starts with a ${r[0]!.toFixed(2)} ms interval`);
    if (r.at(-1)! < 4 - TOL) bad.push(`a run ends with a ${r.at(-1)!.toFixed(2)} ms interval`);
    r.forEach((g, i) => {
      if (g < 1 - TOL) bad.push(`interval of ${g.toFixed(2)} ms is too short`);
      if (i && Math.abs(g - r[i - 1]!) > 0.25 + TOL) bad.push(`interval jumps from ${r[i - 1]!.toFixed(2)} to ${g.toFixed(2)} ms`);
    });
  }
  const last = steps.at(-1)?.ms ?? 0;
  if (last > quietBy) bad.push(`still stepping at ${last.toFixed(0)} ms, expected to finish by ${quietBy} ms`);
  return all(verdict(pos === final, `final position ${pos}, expected ${final}`), verdict(!bad.length, bad.length ? `${bad.length} motion faults, first: ${bad[0]}` : `${steps.length} steps, no motion faults`), lines(t, messages));
}
const move = (name: string, duration_ms: number, stimuli: Stimulus[], final: number, messages: string[], quietBy: number): Check =>
  ({ name, scenario: { duration_ms, stimuli }, judge: (t) => motion(t, final, messages, quietBy) });

/** Not one of the ticket's hidden checks, which turned out to miss this case. Used to prove a planted fix wrong. */
export const stepperJustAhead = move("New target just ahead at full speed", 1100, [say(100, "G600\n"), say(400, "G280\n")], 280, ["AT 280"], 1000);

const stepper: Case = {
  id: "lost-position",
  title: "Carriage loses its place",
  category: "Hard: motion control",
  report: "The camera slider is fine if we wait for each move to finish. If we send a new position while it is still moving, the motor makes a clunk and afterwards the carriage is not where the controller thinks it is.",
  spec: `Serial at 9600 baud. 'G<n>' and a newline sets the target position to n steps, -2000 to 2000. Position starts at 0. A new target can arrive at any time and always replaces the old one.
Each rising edge on D8 is one step. D9 is HIGH for the positive direction and LOW for the negative.
A run is a series of steps in one direction with less than 10 ms between them. Within a run: the first and the last interval between steps are at least 4000 us, no interval is under 1000 us, and an interval differs from the one before it by at most 250 us. D9 never changes within 1 ms of a step. These limits apply at all times, so if a new target is too close or behind, the motor slows down, passes it if it must, and comes back.
When the motor has stopped at the current target it prints 'AT <n>' once, within 20 ms. It prints nothing for targets that were replaced before being reached. If told to go where it already is, it prints 'AT <n>' without moving.
A 400 step move takes no more than 600 ms.`,
  wiring: "D8: step input of the motor driver. D9: direction input.",
  probe: 9, bench: [],
  buggy: `const byte STEP_PIN = 8;
const byte DIR_PIN = 9;

const unsigned int SLOWEST_US = 4000;
const unsigned int FASTEST_US = 1000;
const unsigned int RAMP_US = 200;

long position = 0;
long target = 0;
bool arrived = true;

unsigned int interval = SLOWEST_US;
unsigned long lastStep = 0;

char text[8];
byte length = 0;

void readCommands() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\\n') {
      text[length] = 0;
      if (text[0] == 'G') {
        target = atol(text + 1);
        arrived = false;
      }
      length = 0;
    } else if (length < sizeof(text) - 1) {
      text[length++] = c;
    }
  }
}

long stepsToStop() {
  return (SLOWEST_US - interval) / RAMP_US;
}

void stepOnce(bool forward) {
  digitalWrite(DIR_PIN, forward);
  digitalWrite(STEP_PIN, HIGH);
  delayMicroseconds(5);
  digitalWrite(STEP_PIN, LOW);
  position += forward ? 1 : -1;
}

void updateSpeed(long remaining) {
  if (remaining <= stepsToStop() + 1) {
    if (interval < SLOWEST_US) interval += RAMP_US;
  } else if (interval > FASTEST_US) {
    interval -= RAMP_US;
  }
}

void setup() {
  Serial.begin(9600);
  pinMode(STEP_PIN, OUTPUT);
  pinMode(DIR_PIN, OUTPUT);
}

void loop() {
  readCommands();
  if (arrived) return;

  if (position == target) {
    Serial.print("AT ");
    Serial.println(target);
    arrived = true;
    interval = SLOWEST_US;
    return;
  }

  if (micros() - lastStep >= interval) {
    lastStep = micros();
    stepOnce(target > position);
    updateSpeed(labs(target - position));
  }
}
`,
  reference: `const byte STEP_PIN = 8;
const byte DIR_PIN = 9;

const unsigned int SLOWEST_US = 4000;
const unsigned int RAMP_US = 200;
const int TOP_LEVEL = 15;
const unsigned int TURN_US = 1500;

long position = 0;
long target = 0;
bool arrived = true;

// Speed level n means an interval of SLOWEST_US - n * RAMP_US. -1 means no interval yet in this run.
bool moving = false;
bool forward = true;
int level = -1;
unsigned long lastStep = 0;
unsigned int interval = 0;

char text[8];
byte length = 0;

void readCommands() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\\n') {
      text[length] = 0;
      if (text[0] == 'G') {
        target = atol(text + 1);
        arrived = false;
      }
      length = 0;
    } else if (length < sizeof(text) - 1) {
      text[length++] = c;
    }
  }
}

void stepOnce() {
  lastStep = micros();
  digitalWrite(STEP_PIN, HIGH);
  delayMicroseconds(5);
  digitalWrite(STEP_PIN, LOW);
  position += forward ? 1 : -1;
}

// Picks the next interval, or ends the run. A step at level n needs n more steps to slow down.
void plan() {
  long ahead = forward ? target - position : position - target;
  for (int next = min(level + 1, TOP_LEVEL); next >= max(level - 1, 0); next--) {
    if (next + 1 <= ahead) {
      level = next;
      interval = SLOWEST_US - level * RAMP_US;
      return;
    }
  }
  if (level <= 0) {
    moving = false;
    return;
  }
  level--;
  interval = SLOWEST_US - level * RAMP_US;
}

void setup() {
  Serial.begin(9600);
  pinMode(STEP_PIN, OUTPUT);
  pinMode(DIR_PIN, OUTPUT);
}

void loop() {
  readCommands();

  if (moving) {
    if (micros() - lastStep >= interval) {
      stepOnce();
      plan();
    }
    return;
  }
  if (arrived) return;

  if (position == target) {
    Serial.print("AT ");
    Serial.println(target);
    arrived = true;
    return;
  }
  delayMicroseconds(TURN_US);
  forward = target > position;
  digitalWrite(DIR_PIN, forward);
  delayMicroseconds(TURN_US);
  moving = true;
  level = -1;
  stepOnce();
  plan();
}
`,
  visible: [
    move("One move, start to finish", 900, [say(100, "G400\n")], 400, ["AT 400"], 710),
    move("New target behind, mid-move", 1500, [say(100, "G600\n"), say(400, "G50\n")], 50, ["AT 50"], 1200),
  ],
  hidden: [
    move("New target just behind at full speed", 1200, [say(100, "G600\n"), say(400, "G245\n")], 245, ["AT 245"], 1000),
    move("New target further on while slowing down", 1200, [say(100, "G200\n"), say(325, "G500\n")], 500, ["AT 500"], 900),
    move("Three targets in quick succession", 1800, [say(100, "G300\n"), say(250, "G-100\n"), say(290, "G120\n")], 120, ["AT 120"], 1300),
    move("Tiny moves and a repeat", 700, [say(100, "G1\n"), say(200, "G-1\n"), say(300, "G-1\n"), say(400, "G2\n")], 2, ["AT 1", "AT -1", "AT -1", "AT 2"], 480),
    move("Reversal, then back again", 2200, [say(100, "G-500\n"), say(350, "G0\n"), say(600, "G-300\n")], -300, ["AT -300"], 1800),
  ],
};

// ---------- framed serial protocol ----------
const frame = (...payload: number[]) => String.fromCharCode(0x7e, payload.length, ...payload, payload.reduce((a, b) => a ^ b, payload.length));
const hex = (...payload: number[]) => "RX " + payload.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join("");
const bytes = (...b: number[]) => String.fromCharCode(...b);
const rx = (name: string, stimuli: Stimulus[], want: string[], extra: Partial<Check["scenario"]> = {}): Check =>
  ({ name, scenario: { duration_ms: 600, stimuli, ...extra }, judge: (t) => lines(t, want) });

const protocol: Case = {
  id: "missed-messages",
  title: "Gateway misses good messages",
  category: "Hard: protocol parsing",
  report: "On a clean bench cable the gateway prints every message. In the plant, after a burst of electrical noise, it misses messages that our bus analyser says were perfectly good.",
  spec: `Serial at 115200 baud. Bytes arrive about 1 ms apart.
A frame is: start byte 0x7E, LEN (1 to 16), LEN payload bytes of any value including 0x7E, then CHK, which is the XOR of LEN and all payload bytes.
For each valid frame print 'RX ' and the payload as two uppercase hex digits per byte, on one line, once, in order of arrival, within 20 ms of its last byte unless the next rules delay it.
Bytes are scanned in order. Each 0x7E that is not inside an accepted frame may start a frame. If that candidate turns out to be invalid because LEN is out of range or CHK is wrong, only its 0x7E is discarded, and scanning resumes at the very next byte. So a valid frame that begins inside a failed candidate is still printed. After a valid frame, scanning resumes after its CHK.
If a candidate is incomplete and nothing arrives for 50 ms, it is invalid and is handled the same way. This works at any uptime. Print nothing else.`,
  wiring: "D0/D1: serial link to the bus.",
  probe: 1, bench: [],
  buggy: `const byte START = 0x7E;
const byte MAX_PAYLOAD = 16;

enum State { WAIT_START, WAIT_LENGTH, WAIT_PAYLOAD, WAIT_CHECK };

State state = WAIT_START;
byte payload[MAX_PAYLOAD];
byte length = 0;
byte received = 0;
byte check = 0;

void printHex(byte value) {
  if (value < 0x10) Serial.print('0');
  Serial.print(value, HEX);
}

void report() {
  Serial.print("RX ");
  for (byte i = 0; i < length; i++) printHex(payload[i]);
  Serial.println();
}

void setup() {
  Serial.begin(115200);
}

void loop() {
  if (!Serial.available()) return;
  byte b = Serial.read();

  switch (state) {
    case WAIT_START:
      if (b == START) state = WAIT_LENGTH;
      break;

    case WAIT_LENGTH:
      length = b;
      check = b;
      state = length <= MAX_PAYLOAD ? WAIT_PAYLOAD : WAIT_START;
      break;

    case WAIT_PAYLOAD:
      payload[received++] = b;
      check ^= b;
      if (received == length) state = WAIT_CHECK;
      break;

    case WAIT_CHECK:
      if (b == check) {
        report();
        received = 0;
      }
      state = WAIT_START;
      break;
  }
}
`,
  reference: `const byte START = 0x7E;
const byte MAX_PAYLOAD = 16;
const unsigned long SILENCE_MS = 50;

// Bytes not yet decided on. The first one is always the start of the current candidate.
byte pending[MAX_PAYLOAD + 3];
byte count = 0;
unsigned long lastByte = 0;

void printHex(byte value) {
  if (value < 0x10) Serial.print('0');
  Serial.print(value, HEX);
}

void report() {
  Serial.print("RX ");
  for (byte i = 0; i < pending[1]; i++) printHex(pending[2 + i]);
  Serial.println();
}

void drop(byte n) {
  count -= n;
  memmove(pending, pending + n, count);
}

bool checkMatches() {
  byte check = 0;
  for (byte i = 1; i < pending[1] + 2; i++) check ^= pending[i];
  return check == pending[pending[1] + 2];
}

// Decides on as many bytes as possible and stops at an incomplete candidate.
void scan() {
  while (count > 0) {
    if (pending[0] != START) {
      drop(1);
      continue;
    }
    if (count < 2) return;
    byte length = pending[1];
    if (length < 1 || length > MAX_PAYLOAD) {
      drop(1);
      continue;
    }
    if (count < length + 3) return;
    if (checkMatches()) {
      report();
      drop(length + 3);
    } else {
      drop(1);
    }
  }
}

void setup() {
  Serial.begin(115200);
}

void loop() {
  if (Serial.available()) {
    pending[count++] = Serial.read();
    lastByte = millis();
    scan();
  } else if (count > 0 && millis() - lastByte >= SILENCE_MS) {
    drop(1);
    scan();
  }
}
`,
  visible: [
    rx("Clean messages", [say(50, frame(1, 2, 3) + frame(0xab))], [hex(1, 2, 3), hex(0xab)]),
    rx("Good message after a corrupted one", [say(50, bytes(0x7e, 2, 0x10, 0x20, 0x00) + frame(0x55, 0x66))], [hex(0x55, 0x66)]),
  ],
  hidden: [
    rx("Good message inside a false start", [say(50, bytes(0x7e, 9) + frame(0x41, 0x42) + frame(0x43))], [hex(0x41, 0x42), hex(0x43)]),
    rx("Cut-off message, then silence, then a good one", [say(50, bytes(0x7e, 8, 1, 2, 3)), say(300, frame(0x77))], [hex(0x77)]),
    rx("Good message at the end of a cut-off one", [say(50, bytes(0x7e, 16) + frame(0x31, 0x32))], [hex(0x31, 0x32)]),
    rx("Start byte used as length and as data", [say(50, bytes(0x7e, 0x7e, 0x7e) + frame(0x7e, 0x01, 0x7e))], [hex(0x7e, 0x01, 0x7e)]),
    rx("Length limits", [say(50, bytes(0x7e, 0, 0) + bytes(0x7e, 17) + frame(...Array.from({ length: 16 }, (_, i) => 0xf0 + i)) + frame(9))], [hex(...Array.from({ length: 16 }, (_, i) => 0xf0 + i)), hex(9)]),
    rx("Silence timeout across day 49.7", [say(50, bytes(0x7e, 8, 1)), say(250, frame(0x12, 0x34))], [hex(0x12, 0x34)], { clock_offset_ms: WRAP - 80 }),
    { name: "A short pause does not break a message", scenario: { duration_ms: 400, stimuli: [say(50, frame(1, 2, 3, 4).slice(0, 4)), say(85, frame(1, 2, 3, 4).slice(4))] }, judge: (t) => lines(t, [hex(1, 2, 3, 4)]) },
  ],
};

// ---------- irrigation controller ----------
const VALVES = [4, 5, 6], PUMP = 7;
/** Safety rules that hold in every scenario, then the expected on/off times of each output. */
function watering(t: Trace, pump: [number, number][], valves: [pin: number, on: number, off: number][], messages: string[]): Verdict {
  const spans = (pin: number) => {
    const e = t.edges(pin, 5), out: [number, number][] = [];
    e.forEach((x, i) => { if (x.level) out.push([x.ms, e[i + 1]?.ms ?? t.durationMs]); });
    return out;
  };
  const near = (a: [number, number], b: [number, number]) => Math.abs(a[0] - b[0]) <= 20 && Math.abs(a[1] - b[1]) <= 20;
  const show = (s: number[][]) => s.map((x) => x.map((n) => n.toFixed(0)).join("-")).join(", ") || "never";
  const gotPump = spans(PUMP), gotValves = VALVES.flatMap((p) => spans(p).map((s) => [p, ...s] as [number, number, number])).sort((a, b) => a[1] - b[1]);
  const overlap = gotValves.some((v, i) => i > 0 && v[1] < gotValves[i - 1]![2] - 0.05);
  const dry = gotPump.some((p) => !gotValves.some((v) => v[1] <= p[0] && v[2] >= p[1]));
  return all(
    verdict(!overlap && !dry, overlap ? "two valves were open together" : dry ? "the pump ran without an open valve" : "outputs safe"),
    verdict(gotPump.length === pump.length && gotPump.every((s, i) => near(s, pump[i]!)), `pump on ${show(gotPump)} ms, expected ${show(pump)}`),
    verdict(gotValves.length === valves.length && gotValves.every((v, i) => v[0] === valves[i]![0] && near([v[1], v[2]], [valves[i]![1], valves[i]![2]])), `valves D${gotValves.map((v) => `${v[0]}:${show([v.slice(1)])}`).join(" D")}, expected D${valves.map((v) => v.join(":").replace(/:(\d+):/, ":$1-")).join(" D")}`),
    lines(t, messages));
}
const water = (name: string, duration_ms: number, stimuli: Stimulus[], pump: [number, number][], valves: [number, number, number][], messages: string[], clock_offset_ms = 0): Check =>
  ({ name, scenario: { duration_ms, stimuli, clock_offset_ms }, judge: (t) => watering(t, pump, valves, messages) });

const irrigation: Case = {
  id: "short-watered",
  title: "Pausing short-waters the zone",
  category: "Hard: several faults",
  report: "If someone pauses the irrigation and resumes it later, the zone that was running gets less water than it should, or gets skipped altogether.",
  spec: `Serial at 9600 baud, one command per line, one reply per command.
Valves for zones 1, 2, 3 are on D4, D5, D6 and the pump is on D7, all active high.
'RUN a b c' starts a cycle and replies 'OK'. a, b and c are whole numbers from 0 to 40: the pump time for each zone in tenths of a second. Zones run in order, and a zone with time 0 is skipped completely, so its valve never opens.
For each zone: the valve opens, the pump starts 100 ms later, runs for the zone's time, and stops, and the valve closes 100 ms after that. The next zone's valve opens right after. When the last zone's valve has closed, print 'DONE'. If all three times are 0, reply 'OK' and then print 'DONE' at once.
'PAUSE' freezes a running cycle and replies 'OK': the pump goes off, the open valve stays open, and time stops counting. 'RESUME' replies 'OK' and carries on exactly where the cycle was, so each zone still gets its full pump time in total. Pausing for any length of time, and more than once, must work.
'STOP' ends a running or paused cycle and replies 'STOPPED': the pump goes off at once and the open valve closes 100 ms later. 'DONE' is not printed. Until that valve has closed the controller still counts as running for RUN, but PAUSE and STOP reply 'ERR'.
Anything else replies 'ERR' and changes nothing: RUN while a cycle is running or paused, PAUSE when nothing is running or it is already paused, RESUME when not paused, STOP when idle, wrong or out of range numbers, and unknown commands.
All output changes happen within 20 ms of their due time, at any uptime.`,
  wiring: "D4, D5, D6: valves. D7: pump.",
  probe: 7, bench: [],
  buggy: `const byte VALVES[] = {4, 5, 6};
const byte PUMP = 7;
const unsigned long SETTLE_MS = 100;

enum Phase { IDLE, OPENING, PUMPING, CLOSING };

Phase phase = IDLE;
bool paused = false;
byte zone = 0;
int tenths[3];
unsigned long phaseEnds = 0;

char text[24];
byte length = 0;

void enter(Phase next, unsigned long duration) {
  phase = next;
  phaseEnds = millis() + duration;
}

void openZone() {
  digitalWrite(VALVES[zone], HIGH);
  enter(OPENING, SETTLE_MS);
}

void stopCycle() {
  digitalWrite(PUMP, LOW);
  digitalWrite(VALVES[zone], LOW);
  phase = IDLE;
}

void handle() {
  int a, b, c;
  if (sscanf(text, "RUN %d %d %d", &a, &b, &c) == 3) {
    if (phase != IDLE) {
      Serial.println("ERR");
      return;
    }
    tenths[0] = a;
    tenths[1] = b;
    tenths[2] = c;
    zone = 0;
    Serial.println("OK");
    openZone();
  } else if (strcmp(text, "PAUSE") == 0 && phase != IDLE) {
    paused = true;
    digitalWrite(PUMP, LOW);
    Serial.println("OK");
  } else if (strcmp(text, "RESUME") == 0 && paused) {
    paused = false;
    if (phase == PUMPING) digitalWrite(PUMP, HIGH);
    Serial.println("OK");
  } else if (strcmp(text, "STOP") == 0 && phase != IDLE) {
    stopCycle();
    Serial.println("STOPPED");
  } else {
    Serial.println("ERR");
  }
}

void readCommands() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\\n') {
      text[length] = 0;
      handle();
      length = 0;
    } else if (length < sizeof(text) - 1) {
      text[length++] = c;
    }
  }
}

void advance() {
  if (phase == OPENING) {
    digitalWrite(PUMP, HIGH);
    enter(PUMPING, tenths[zone] * 100UL);
  } else if (phase == PUMPING) {
    digitalWrite(PUMP, LOW);
    enter(CLOSING, SETTLE_MS);
  } else {
    digitalWrite(VALVES[zone], LOW);
    if (++zone < 3) {
      openZone();
    } else {
      phase = IDLE;
      Serial.println("DONE");
    }
  }
}

void setup() {
  Serial.begin(9600);
  for (byte i = 0; i < 3; i++) pinMode(VALVES[i], OUTPUT);
  pinMode(PUMP, OUTPUT);
}

void loop() {
  readCommands();
  if (phase != IDLE && !paused && millis() >= phaseEnds) advance();
}
`,
  reference: `const byte VALVES[] = {4, 5, 6};
const byte PUMP = 7;
const unsigned long SETTLE_MS = 100;

enum Phase { IDLE, OPENING, PUMPING, CLOSING, STOPPING };

Phase phase = IDLE;
bool paused = false;
byte zone = 0;
int tenths[3];
unsigned long phaseStarted = 0;
unsigned long phaseLength = 0;
unsigned long pausedAt = 0;

char text[24];
byte length = 0;
bool tooLong = false;

void enter(Phase next, unsigned long duration) {
  phase = next;
  phaseStarted = millis();
  phaseLength = duration;
}

// Opens the next zone that has any time, starting at the current one, or ends the cycle.
void openZone() {
  while (zone < 3 && tenths[zone] == 0) zone++;
  if (zone == 3) {
    phase = IDLE;
    Serial.println("DONE");
    return;
  }
  digitalWrite(VALVES[zone], HIGH);
  enter(OPENING, SETTLE_MS);
}

bool running() {
  return phase != IDLE && phase != STOPPING;
}

bool parseRun(int *out) {
  if (strncmp(text, "RUN ", 4) != 0) return false;
  const char *p = text + 4;
  for (byte i = 0; i < 3; i++) {
    if (!isDigit(*p)) return false;
    int value = 0;
    while (isDigit(*p)) {
      value = value * 10 + (*p++ - '0');
      if (value > 40) return false;
    }
    out[i] = value;
    if (*p++ != (i < 2 ? ' ' : 0)) return false;
  }
  return true;
}

void handle() {
  int times[3];
  if (!tooLong && phase == IDLE && parseRun(times)) {
    memcpy(tenths, times, sizeof(tenths));
    zone = 0;
    Serial.println("OK");
    openZone();
  } else if (!tooLong && strcmp(text, "PAUSE") == 0 && running() && !paused) {
    paused = true;
    pausedAt = millis();
    digitalWrite(PUMP, LOW);
    Serial.println("OK");
  } else if (!tooLong && strcmp(text, "RESUME") == 0 && paused) {
    paused = false;
    phaseStarted += millis() - pausedAt;
    if (phase == PUMPING) digitalWrite(PUMP, HIGH);
    Serial.println("OK");
  } else if (!tooLong && strcmp(text, "STOP") == 0 && running()) {
    paused = false;
    digitalWrite(PUMP, LOW);
    enter(STOPPING, SETTLE_MS);
    Serial.println("STOPPED");
  } else {
    Serial.println("ERR");
  }
}

void readCommands() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\\n') {
      text[length] = 0;
      handle();
      length = 0;
      tooLong = false;
    } else if (length < sizeof(text) - 1) {
      text[length++] = c;
    } else {
      tooLong = true;
    }
  }
}

void advance() {
  if (phase == OPENING) {
    digitalWrite(PUMP, HIGH);
    enter(PUMPING, tenths[zone] * 100UL);
  } else if (phase == PUMPING) {
    digitalWrite(PUMP, LOW);
    enter(CLOSING, SETTLE_MS);
  } else {
    digitalWrite(VALVES[zone], LOW);
    if (phase == STOPPING) {
      phase = IDLE;
      return;
    }
    zone++;
    openZone();
  }
}

void setup() {
  Serial.begin(9600);
  for (byte i = 0; i < 3; i++) pinMode(VALVES[i], OUTPUT);
  pinMode(PUMP, OUTPUT);
}

void loop() {
  readCommands();
  if (phase != IDLE && !paused && millis() - phaseStarted >= phaseLength) advance();
}
`,
  visible: [
    water("Three zones in order", 1500, [say(50, "RUN 2 1 3\n")], [[161, 361], [561, 661], [861, 1161]], [[4, 61, 461], [5, 461, 761], [6, 761, 1261]], ["OK", "DONE"]),
    water("Pause and resume keeps the full time", 1900, [say(50, "RUN 5 1 1\n"), say(300, "PAUSE\n"), say(700, "RESUME\n")], [[161, 306], [707, 1062], [1262, 1362], [1562, 1662]], [[4, 61, 1162], [5, 1162, 1462], [6, 1462, 1762]], ["OK", "OK", "OK", "DONE"]),
  ],
  hidden: [
    water("Zones with no time are skipped", 900, [say(50, "RUN 0 2 0\n")], [[161, 361]], [[5, 61, 461]], ["OK", "DONE"]),
    water("Stop shuts the valve after the pump", 700, [say(50, "RUN 9 9 9\n"), say(300, "STOP\n"), say(350, "STOP\n"), say(500, "STOP\n")], [[161, 305]], [[4, 61, 405]], ["OK", "STOPPED", "ERR", "ERR"]),
    water("Stop while paused, then a fresh cycle", 1500, [say(50, "RUN 9 9 9\n"), say(300, "PAUSE\n"), say(400, "STOP\n"), say(700, "RUN 2 0 0\n")], [[161, 306], [811, 1011]], [[4, 61, 505], [4, 711, 1111]], ["OK", "OK", "STOPPED", "OK", "DONE"]),
    water("Paused twice, once before the pump starts", 1900, [say(50, "RUN 4 0 1\n"), say(100, "PAUSE\n"), say(300, "RESUME\n"), say(500, "PAUSE\n"), say(550, "PAUSE\n"), say(900, "RESUME\n")], [[362, 506], [907, 1163], [1363, 1463]], [[4, 61, 1263], [6, 1263, 1563]], ["OK", "OK", "OK", "OK", "ERR", "OK", "DONE"]),
    water("Commands that must be refused", 900, [say(20, "RESUME\n"), say(60, "PAUSE\n"), say(100, "RUN 1 2\n"), say(150, "RUN 1 2 41\n"), say(200, "RUN 1 -2 3\n"), say(260, "RUN 1 1 1 1\n"), say(320, "RUN 1 1 1x\n"), say(380, "run 1 1 1\n"), say(440, "RUN 0 0 0\n")], [], [], ["ERR", "ERR", "ERR", "ERR", "ERR", "ERR", "ERR", "ERR", "OK", "DONE"]),
    water("Pause across day 49.7", 1500, [say(50, "RUN 5 0 0\n"), say(300, "PAUSE\n"), say(700, "RESUME\n")], [[161, 306], [707, 1062]], [[4, 61, 1162]], ["OK", "OK", "OK", "DONE"], WRAP - 500),
  ],
};

export const hardCases: Case[] = [stepper, protocol, irrigation];
