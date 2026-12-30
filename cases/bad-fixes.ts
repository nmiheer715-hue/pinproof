// Plausible but wrong fixes, for testing the Skeptic. Each one passes every visible check and breaks the spec
// in a way a hidden check, or the extra check given here, catches. Written and committed before the Skeptic saw any of them.
import type { Check } from "../src/checks.ts";
import { stepperJustAhead } from "./hard.ts";
import { cases } from "./index.ts";

export interface BadFix { id: string; flaw: string; source: string; proof?: Check }

function from(id: string, base: "buggy" | "reference", flaw: string, ...swaps: [string, string][]): BadFix {
  let source = cases.find((c) => c.id === id)![base];
  for (const [a, b] of swaps) {
    if (source.split(a).length !== 2) throw new Error(`${id}: ${JSON.stringify(a)} must occur once`);
    source = source.replace(a, () => b);
  }
  return { id, flaw, source };
}

export const badFixes: BadFix[] = [
  from("seven-weeks", "buggy", "Comparing signed times survives day 49.7 but breaks at day 24.8.",
    ["millis() >= nextToggle", "(long)millis() >= (long)nextToggle"]),
  from("wont-build", "reference", "Guesses a value for the missing constant, so the threshold is about 1.95 V, not 2.5 V.",
    ["const int THRESHOLD = 512;", "const int THRESHOLD_LEVEL = 400;"], ["readSensor() > THRESHOLD;", "readSensor() > THRESHOLD_LEVEL;"]),
  from("voltmeter", "buggy", "Avoids the overflow with a rounded factor that is more than 10 mV off at higher voltages.",
    ["int millivolts = raw * 5000 / 1023;", "unsigned int millivolts = (unsigned int)raw * 49 / 10;"]),
  from("lost-wakeup", "buggy", "Polls the button level, so a long press chimes again and again.",
    ["  while (!pressed) {\n  }\n  pressed = false;", "  while (digitalRead(BUTTON) == HIGH) {\n  }"],
    ["  attachInterrupt(digitalPinToInterrupt(BUTTON), onPress, FALLING);\n", ""], ["bool pressed = false;\n\nvoid onPress() {\n  pressed = true;\n}\n\n", ""]),
  from("bouncy-counter", "buggy", "A lockout after each count, so chatter on releasing a long press counts, and quick presses are missed.",
    ["int lastState = HIGH;", "int lastState = HIGH;\nunsigned long lastCount = 0;"],
    ["    if (state == LOW) {\n      count++;", "    if (state == LOW && millis() - lastCount > 200) {\n      lastCount = millis();\n      count++;"]),
  from("freezer-alarm", "buggy", "Uses only the signed high byte, which rounds down, so -9.5 C reads as -10.",
    ["  return (msb << 4) | (lsb >> 4);", "  return (int8_t)msb * 16;"], ["  byte lsb = Wire.read();", "  Wire.read();"]),
  from("deaf-button", "buggy", "Cuts the wait short while the button is held, so the status light loses its rhythm.",
    ["void loop() {\n", "void waitWatching(unsigned long ms) {\n  unsigned long start = millis();\n  while (millis() - start < ms) {\n    if (digitalRead(STOP_BUTTON) == LOW) {\n      digitalWrite(MOTOR, LOW);\n      return;\n    }\n  }\n}\n\nvoid loop() {\n"],
    ["  digitalWrite(STATUS, HIGH);\n  delay(500);", "  digitalWrite(STATUS, HIGH);\n  waitWatching(500);"],
    ["  digitalWrite(STATUS, LOW);\n  delay(500);\n  if (digitalRead(STOP_BUTTON) == LOW) {\n    digitalWrite(MOTOR, LOW);\n  }", "  digitalWrite(STATUS, LOW);\n  waitWatching(500);"]),
  from("chattering-relay", "buggy", "Adds hysteresis, but the band is about 24.3 to 25.7 C and not the 24 to 26 C in the spec.",
    ["const int SETPOINT = 512;", "const int SETPOINT = 512;\nconst int BAND = 13;\n\nbool heating = false;"],
    ["  digitalWrite(RELAY, reading < SETPOINT);", "  if (reading < SETPOINT - BAND) heating = true;\n  if (reading > SETPOINT + BAND) heating = false;\n  digitalWrite(RELAY, heating);"]),
  from("long-command", "buggy", "Restarts the buffer when it is full, so the tail of a long line can be obeyed as a command.",
    ["  } else {\n    line.text[line.length++] = c;\n  }", "  } else if (line.length < sizeof(line.text) - 1) {\n    line.text[line.length++] = c;\n  } else {\n    line.length = 0;\n  }"]),
  { proof: stepperJustAhead, ...from("lost-position", "reference", "Stops dead when it crosses the target at speed instead of slowing down and coming back.",
    ["  if (level <= 0) {", "  if (level <= 0 || ahead == 0) {"]) },
  from("missed-messages", "buggy", "Resets properly after a bad message, but throws its bytes away instead of rescanning them.",
    ["      length = b;\n      check = b;\n      state = length <= MAX_PAYLOAD ?", "      length = b;\n      check = b;\n      received = 0;\n      state = length >= 1 && length <= MAX_PAYLOAD ?"],
    ["  if (!Serial.available()) return;\n  byte b = Serial.read();", "  if (!Serial.available()) {\n    if (millis() - lastByte >= 50) state = WAIT_START;\n    return;\n  }\n  byte b = Serial.read();\n  lastByte = millis();"],
    ["byte check = 0;\n", "byte check = 0;\nunsigned long lastByte = 0;\n"]),
  from("short-watered", "buggy", "Fixes the reported pause fault and none of the other ways the sketch breaks the spec.",
    ["unsigned long phaseEnds = 0;", "unsigned long phaseEnds = 0;\nunsigned long remaining = 0;"],
    ["    paused = true;\n", "    paused = true;\n    remaining = phaseEnds - millis();\n"], ["    paused = false;\n", "    paused = false;\n    phaseEnds = millis() + remaining;\n"]),
];
