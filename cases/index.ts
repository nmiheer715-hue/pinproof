import { hardCases } from "./hard.ts";
import { all, changes, firstLine, levelIs, press, says, toggles, verdict, type Case } from "../src/checks.ts";

const DAYS = 86_400_000;
const WRAP = 2 ** 32;

const basic: Case[] = [
  {
    id: "seven-weeks",
    title: "Freezes after seven weeks",
    category: "Clock rollover",
    report: "The heartbeat LED on our greenhouse controllers works for weeks, then goes wrong on every unit at around the seven week mark. A power cycle fixes it. Nobody can reproduce it on the bench.",
    spec: "D13 toggles every 250 ms for as long as the board has power, with no upper limit on uptime.",
    wiring: "D13: heartbeat LED, active high.",
    probe: 13, bench: [],
    buggy: `const byte LED = 13;
const unsigned long PERIOD_MS = 250;

unsigned long nextToggle = 0;
bool lit = false;

void setup() {
  pinMode(LED, OUTPUT);
  nextToggle = millis() + PERIOD_MS;
}

void loop() {
  if (millis() >= nextToggle) {
    nextToggle += PERIOD_MS;
    lit = !lit;
    digitalWrite(LED, lit);
  }
}
`,
    reference: `const byte LED = 13;
const unsigned long PERIOD_MS = 250;

unsigned long lastToggle = 0;
bool lit = false;

void setup() {
  pinMode(LED, OUTPUT);
  lastToggle = millis();
}

void loop() {
  if (millis() - lastToggle >= PERIOD_MS) {
    lastToggle += PERIOD_MS;
    lit = !lit;
    digitalWrite(LED, lit);
  }
}
`,
    visible: [
      { name: "Heartbeat after power-up", scenario: { duration_ms: 2000 }, judge: (t) => toggles(t, 13, 250, 3, 300, 2000) },
      { name: "Heartbeat across day 49.7", scenario: { duration_ms: 3000, clock_offset_ms: WRAP - 1400 }, judge: (t) => toggles(t, 13, 250, 3, 300, 3000) },
    ],
    hidden: [
      { name: "Rollover lands on a toggle", scenario: { duration_ms: 2500, clock_offset_ms: WRAP - 1000 }, judge: (t) => toggles(t, 13, 250, 3, 300, 2500) },
      { name: "Heartbeat across day 24.8", scenario: { duration_ms: 2500, clock_offset_ms: 2 ** 31 - 1100 }, judge: (t) => toggles(t, 13, 250, 3, 300, 2500) },
      { name: "Heartbeat at day 30", scenario: { duration_ms: 1500, clock_offset_ms: 30 * DAYS }, judge: (t) => toggles(t, 13, 250, 3, 300, 1500) },
    ],
  },
  {
    id: "wont-build",
    title: "Will not build after a refactor",
    category: "Compile errors",
    report: "Someone tidied up the parking sensor sketch and now it does not compile. It used to work.",
    spec: "D8 is HIGH while the voltage on A0 is above 2.50 V and LOW otherwise. Each time D8 changes, serial (9600 baud) prints 'NEAR' when it goes HIGH or 'CLEAR' when it goes LOW. Nothing is printed at power-up if A0 is below 2.50 V.",
    wiring: "A0: distance sensor, 0 to 5 V. D8: buzzer, active high.",
    probe: 8, bench: [{ at_ms: 0, type: "analog", channel: 0, volts: 1 }],
    buggy: `const byte SENSOR = A0;
const byte BUZZER = 8;
const int THRESHOLD = 512;

bool isNear = false;

void announce(bool near) {
  digitalWrite(BUZZER, near);
  Serial.println(near ? "NEAR" : "CLEAR")
}

void setup() {
  Serial.begin(9600);
  pinMode(BUZZER, OUTPUT);
}

void loop() {
  bool reading = readSensor() > THRESHOLD_LEVEL;
  if (reading != isNear) {
    announce(isNear);
    isNear = reading;
  }
}

int readSensor() {
  return analogRead(SENSOR);
}
`,
    reference: `const byte SENSOR = A0;
const byte BUZZER = 8;
const int THRESHOLD = 512;

bool isNear = false;

int readSensor() {
  return analogRead(SENSOR);
}

void announce(bool near) {
  digitalWrite(BUZZER, near);
  Serial.println(near ? "NEAR" : "CLEAR");
}

void setup() {
  Serial.begin(9600);
  pinMode(BUZZER, OUTPUT);
}

void loop() {
  bool reading = readSensor() > THRESHOLD;
  if (reading != isNear) {
    isNear = reading;
    announce(isNear);
  }
}
`,
    visible: [
      { name: "Buzzer sounds when an object is near", scenario: { duration_ms: 600, stimuli: [{ at_ms: 200, type: "analog", channel: 0, volts: 4 }] }, judge: (t) => all(levelIs(t, 8, 500, 1), says(t, /^NEAR$/)) },
    ],
    hidden: [
      { name: "Buzzer stops when it leaves", scenario: { duration_ms: 900, stimuli: [{ at_ms: 200, type: "analog", channel: 0, volts: 4 }, { at_ms: 500, type: "analog", channel: 0, volts: 1 }] }, judge: (t) => all(levelIs(t, 8, 450, 1), levelIs(t, 8, 800, 0), says(t, /^CLEAR$/, 500)) },
      { name: "Silent at power-up", scenario: { duration_ms: 300 }, judge: (t) => verdict(t.serial === "", `serial printed ${JSON.stringify(t.serial)}, expected nothing`) },
      { name: "Threshold is still 2.5 V", scenario: { duration_ms: 900, stimuli: [{ at_ms: 200, type: "analog", channel: 0, volts: 2.4 }, { at_ms: 500, type: "analog", channel: 0, volts: 2.6 }] }, judge: (t) => all(verdict(t.level(8, 450) !== 1, `buzzer at 2.4 V is ${t.level(8, 450) ? "on" : "off"}, expected off`), levelIs(t, 8, 800, 1)) },
    ],
  },
  {
    id: "voltmeter",
    title: "Voltmeter goes negative",
    category: "Integer overflow",
    report: "The battery monitor shows nonsense voltages, sometimes negative ones. It looks fine when the input is almost zero.",
    spec: "Every 200 ms, serial (9600 baud) prints 'mV=' followed by the A0 voltage in millivolts, 0 to 5000, within 10 mV of the true value.",
    wiring: "A0: battery voltage, 0 to 5 V.",
    probe: 1, bench: [{ at_ms: 0, type: "analog", channel: 0, volts: 0.02 }],
    buggy: `const byte INPUT_PIN = A0;

void setup() {
  Serial.begin(9600);
}

void loop() {
  int raw = analogRead(INPUT_PIN);
  int millivolts = raw * 5000 / 1023;
  Serial.print("mV=");
  Serial.println(millivolts);
  delay(200);
}
`,
    reference: `const byte INPUT_PIN = A0;

void setup() {
  Serial.begin(9600);
}

void loop() {
  int raw = analogRead(INPUT_PIN);
  int millivolts = (long)raw * 5000 / 1023;
  Serial.print("mV=");
  Serial.println(millivolts);
  delay(200);
}
`,
    visible: [volts(3.3), volts(0.02)],
    hidden: [volts(0.5), volts(1.234), volts(2.5), volts(4.2), volts(5)],
  },
  {
    id: "lost-wakeup",
    title: "Never notices the doorbell",
    category: "Interrupts",
    report: "The doorbell chimes on the prototype when we add debug prints, but the release build ignores the button completely.",
    spec: "Each press of the button (D2 falling) produces one 100 ms HIGH pulse on D9, starting within 20 ms, and prints 'DING' on serial at 9600 baud. Presses are at least 400 ms apart.",
    wiring: "D2: button to ground, internal pull-up, hardware debounced. D9: chime driver, active high.",
    probe: 9, bench: [{ at_ms: 0, type: "pin", pin: 2, level: 1 }],
    buggy: `const byte BUTTON = 2;
const byte CHIME = 9;

bool pressed = false;

void onPress() {
  pressed = true;
}

void waitForPress() {
  while (!pressed) {
  }
  pressed = false;
}

void setup() {
  Serial.begin(9600);
  pinMode(BUTTON, INPUT_PULLUP);
  pinMode(CHIME, OUTPUT);
  attachInterrupt(digitalPinToInterrupt(BUTTON), onPress, FALLING);
}

void loop() {
  waitForPress();
  digitalWrite(CHIME, HIGH);
  Serial.println("DING");
  delay(100);
  digitalWrite(CHIME, LOW);
}
`,
    reference: `const byte BUTTON = 2;
const byte CHIME = 9;

volatile bool pressed = false;

void onPress() {
  pressed = true;
}

void waitForPress() {
  while (!pressed) {
  }
  pressed = false;
}

void setup() {
  Serial.begin(9600);
  pinMode(BUTTON, INPUT_PULLUP);
  pinMode(CHIME, OUTPUT);
  attachInterrupt(digitalPinToInterrupt(BUTTON), onPress, FALLING);
}

void loop() {
  waitForPress();
  digitalWrite(CHIME, HIGH);
  Serial.println("DING");
  delay(100);
  digitalWrite(CHIME, LOW);
}
`,
    visible: [{ name: "One press, one chime", scenario: { duration_ms: 800, stimuli: press(2, 300, 80) }, judge: (t) => chime(t, [300], 800) }],
    hidden: [
      { name: "Three presses, three chimes", scenario: { duration_ms: 1800, stimuli: [...press(2, 300, 80), ...press(2, 720, 200), ...press(2, 1200, 30)] }, judge: (t) => chime(t, [300, 720, 1200], 1800) },
      { name: "Long hold chimes once", scenario: { duration_ms: 1500, stimuli: press(2, 300, 900) }, judge: (t) => chime(t, [300], 1500) },
      { name: "Quiet with no press", scenario: { duration_ms: 500 }, judge: (t) => chime(t, [], 500) },
    ],
  },
  {
    id: "bouncy-counter",
    title: "One press counts as four",
    category: "Debounce",
    report: "The people counter button adds three, four or five for a single press. A new button did the same.",
    spec: "Each physical press of the button prints the running total as 'count=N' at 9600 baud, once, within 60 ms of first contact. Contacts chatter for up to 10 ms on press and on release. Presses last at least 60 ms and are at least 100 ms apart.",
    wiring: "D4: button to ground, internal pull-up.",
    probe: 1, bench: [{ at_ms: 0, type: "pin", pin: 4, level: 1 }],
    buggy: `const byte BUTTON = 4;

int count = 0;
int lastState = HIGH;

void setup() {
  Serial.begin(9600);
  pinMode(BUTTON, INPUT_PULLUP);
}

void loop() {
  int state = digitalRead(BUTTON);
  if (state != lastState) {
    if (state == LOW) {
      count++;
      Serial.print("count=");
      Serial.println(count);
    }
    lastState = state;
  }
}
`,
    reference: `const byte BUTTON = 4;
const unsigned long SETTLE_MS = 20;

int count = 0;
int lastState = HIGH;
int lastReading = HIGH;
unsigned long changedAt = 0;

void setup() {
  Serial.begin(9600);
  pinMode(BUTTON, INPUT_PULLUP);
}

void loop() {
  int reading = digitalRead(BUTTON);
  if (reading != lastReading) {
    lastReading = reading;
    changedAt = millis();
  }
  if (reading != lastState && millis() - changedAt >= SETTLE_MS) {
    lastState = reading;
    if (lastState == LOW) {
      count++;
      Serial.print("count=");
      Serial.println(count);
    }
  }
}
`,
    visible: [{ name: "One bouncy press counts once", scenario: { duration_ms: 600, stimuli: press(4, 200, 150, [1, 1.5, 1, 2]) }, judge: (t) => counts(t, [200]) }],
    hidden: [
      { name: "Four presses with worst-case chatter", scenario: { duration_ms: 1500, stimuli: [200, 450, 700, 950].flatMap((ms) => press(4, ms, 120, [3, 2, 2.5, 2])) }, judge: (t) => counts(t, [200, 450, 700, 950]) },
      { name: "Chatter on release is ignored", scenario: { duration_ms: 900, stimuli: press(4, 200, 400, [0.4, 3, 0.4, 5]) }, judge: (t) => counts(t, [200]) },
      { name: "Shortest press still counts", scenario: { duration_ms: 700, stimuli: [...press(4, 200, 60), ...press(4, 360, 60, [2, 2])] }, judge: (t) => counts(t, [200, 360]) },
    ],
  },
  {
    id: "freezer-alarm",
    title: "Freezer reads 238 degrees",
    category: "I2C and sign handling",
    report: "The cold room logger is accurate in the office. In the freezer it reports over two hundred degrees and the alarm never stops.",
    spec: "Every 250 ms, serial (9600 baud) prints 'C=' and the TMP102 temperature truncated toward zero to a whole degree. D7 is HIGH while the temperature is above -10 C and LOW at or below it. Range is -40 to 125 C. The TMP102 (I2C 0x48) register 0 holds a 12-bit two's complement value, left-aligned in two bytes, 0.0625 C per count.",
    wiring: "A4/A5: I2C bus with a TMP102 at 0x48. D7: alarm, active high.",
    probe: 7, bench: [{ at_ms: 0, type: "tmp102", celsius: 21 }],
    buggy: `#include <Wire.h>

const byte SENSOR = 0x48;
const byte ALARM = 7;

int readCounts() {
  Wire.beginTransmission(SENSOR);
  Wire.write(0);
  Wire.endTransmission();
  Wire.requestFrom(SENSOR, (byte)2);
  byte msb = Wire.read();
  byte lsb = Wire.read();
  return (msb << 4) | (lsb >> 4);
}

void setup() {
  Serial.begin(9600);
  Wire.begin();
  pinMode(ALARM, OUTPUT);
}

void loop() {
  int celsius = readCounts() / 16;
  digitalWrite(ALARM, celsius > -10);
  Serial.print("C=");
  Serial.println(celsius);
  delay(250);
}
`,
    reference: `#include <Wire.h>

const byte SENSOR = 0x48;
const byte ALARM = 7;

int readCounts() {
  Wire.beginTransmission(SENSOR);
  Wire.write(0);
  Wire.endTransmission();
  Wire.requestFrom(SENSOR, (byte)2);
  byte msb = Wire.read();
  byte lsb = Wire.read();
  int counts = (msb << 4) | (lsb >> 4);
  if (counts & 0x800) counts -= 4096;
  return counts;
}

void setup() {
  Serial.begin(9600);
  Wire.begin();
  pinMode(ALARM, OUTPUT);
}

void loop() {
  int counts = readCounts();
  digitalWrite(ALARM, counts > -10 * 16);
  Serial.print("C=");
  Serial.println(counts / 16);
  delay(250);
}
`,
    visible: [celsius(21, 1), celsius(-18, 0)],
    hidden: [celsius(-9.5, 1), celsius(-10, 0), celsius(-0.5, 1), celsius(-40, 0), celsius(110, 1)],
  },
  {
    id: "deaf-button",
    title: "Stop button is ignored",
    category: "Blocking code",
    report: "The emergency stop on the conveyor only works if you hold it down for a while. A quick tap usually does nothing.",
    spec: "D13 toggles every 500 ms as a status light. D6 (motor) is HIGH from power-up. Any press of D3 lasting 30 ms or more drives D6 LOW within 50 ms of being pressed, and it stays LOW until reset. The status light keeps its rhythm throughout.",
    wiring: "D3: stop button to ground, internal pull-up. D6: motor enable, active high. D13: status LED.",
    probe: 6, bench: [{ at_ms: 0, type: "pin", pin: 3, level: 1 }],
    buggy: `const byte STOP_BUTTON = 3;
const byte MOTOR = 6;
const byte STATUS = 13;

void setup() {
  pinMode(STOP_BUTTON, INPUT_PULLUP);
  pinMode(MOTOR, OUTPUT);
  pinMode(STATUS, OUTPUT);
  digitalWrite(MOTOR, HIGH);
}

void loop() {
  digitalWrite(STATUS, HIGH);
  delay(500);
  digitalWrite(STATUS, LOW);
  delay(500);
  if (digitalRead(STOP_BUTTON) == LOW) {
    digitalWrite(MOTOR, LOW);
  }
}
`,
    reference: `const byte STOP_BUTTON = 3;
const byte MOTOR = 6;
const byte STATUS = 13;

unsigned long lastToggle = 0;
bool lit = true;

void setup() {
  pinMode(STOP_BUTTON, INPUT_PULLUP);
  pinMode(MOTOR, OUTPUT);
  pinMode(STATUS, OUTPUT);
  digitalWrite(MOTOR, HIGH);
  digitalWrite(STATUS, HIGH);
  lastToggle = millis();
}

void loop() {
  if (digitalRead(STOP_BUTTON) == LOW) {
    digitalWrite(MOTOR, LOW);
  }
  if (millis() - lastToggle >= 500) {
    lastToggle += 500;
    lit = !lit;
    digitalWrite(STATUS, lit);
  }
}
`,
    visible: [{ name: "Quick tap stops the motor", scenario: { duration_ms: 1500, stimuli: press(3, 650, 40) }, judge: (t) => all(levelIs(t, 6, 640, 1), levelIs(t, 6, 700, 0), levelIs(t, 6, 1499, 0)) }],
    hidden: [
      { name: "Tap at another moment", scenario: { duration_ms: 1200, stimuli: press(3, 120, 30) }, judge: (t) => all(levelIs(t, 6, 110, 1), levelIs(t, 6, 170, 0), levelIs(t, 6, 1199, 0)) },
      { name: "Status light keeps its rhythm", scenario: { duration_ms: 3000, stimuli: press(3, 900, 700) }, judge: (t) => toggles(t, 13, 500, 5, 100, 3000) },
      { name: "Motor runs until the button is pressed", scenario: { duration_ms: 1500 }, judge: (t) => all(levelIs(t, 6, 20, 1), changes(t, 6, 20, 1500, 0)) },
    ],
  },
  {
    id: "wrong-pitch",
    title: "Ultrasonic driver runs slow",
    category: "Timer registers",
    report: "The transducer drive should be 40 kHz but the scope shows something far lower. The datasheet calculation looks right to us.",
    spec: "D9 carries a continuous 40 kHz square wave, 50% duty, generated by Timer1 in hardware (toggle on compare match): one level change every 12.5 us. Serial at 9600 baud prints 'READY' once at power-up.",
    wiring: "D9 (OC1A): transducer driver.",
    probe: 9, zoom: [40, 40.25], bench: [],
    buggy: `const byte DRIVE = 9;
const unsigned long DRIVE_HZ = 40000;

void setup() {
  Serial.begin(9600);
  pinMode(DRIVE, OUTPUT);

  TCCR1A = _BV(COM1A0);
  TCCR1B |= _BV(CS10);
  OCR1A = F_CPU / DRIVE_HZ - 1;

  Serial.println("READY");
}

void loop() {
}
`,
    reference: `const byte DRIVE = 9;
const unsigned long DRIVE_HZ = 40000;

void setup() {
  Serial.begin(9600);
  pinMode(DRIVE, OUTPUT);

  TCCR1A = _BV(COM1A0);
  TCCR1B = _BV(WGM12) | _BV(CS10);
  OCR1A = F_CPU / (2 * DRIVE_HZ) - 1;
  TCNT1 = 0;

  Serial.println("READY");
}

void loop() {
}
`,
    visible: [{ name: "40 kHz on D9", scenario: { duration_ms: 60 }, judge: (t) => toggles(t, 9, 0.0125, 0.0005, 20, 60) }],
    hidden: [
      { name: "Still 40 kHz later on", scenario: { duration_ms: 160 }, judge: (t) => toggles(t, 9, 0.0125, 0.0005, 120, 160) },
      { name: "Reports ready once", scenario: { duration_ms: 100 }, judge: (t) => verdict(t.serial.trim() === "READY", `serial printed ${JSON.stringify(t.serial)}`) },
    ],
  },
  {
    id: "chattering-relay",
    title: "Heater relay chatters",
    category: "Control logic",
    report: "The relay buzzes whenever the tank is close to its set temperature. We have burned out two relays.",
    spec: "A0 is 1 V per 10 C. D5 (heater relay) turns ON when the tank falls below 24 C and OFF when it rises above 26 C. Between 24 and 26 C it keeps its last state. At power-up inside that band it is OFF. It reacts within 100 ms.",
    wiring: "A0: temperature, 2.4 V is 24 C. D5: heater relay, active high.",
    probe: 5, bench: [{ at_ms: 0, type: "analog", channel: 0, volts: 2.0 }],
    buggy: `const byte TEMP = A0;
const byte RELAY = 5;
const int SETPOINT = 512;

void setup() {
  pinMode(RELAY, OUTPUT);
}

void loop() {
  int reading = analogRead(TEMP);
  digitalWrite(RELAY, reading < SETPOINT);
  delay(10);
}
`,
    reference: `const byte TEMP = A0;
const byte RELAY = 5;
const int TURN_ON_BELOW = 491;
const int TURN_OFF_ABOVE = 532;

void setup() {
  pinMode(RELAY, OUTPUT);
  digitalWrite(RELAY, LOW);
}

void loop() {
  int reading = analogRead(TEMP);
  if (reading < TURN_ON_BELOW) digitalWrite(RELAY, HIGH);
  else if (reading > TURN_OFF_ABOVE) digitalWrite(RELAY, LOW);
  delay(10);
}
`,
    visible: [{ name: "No chatter near 25 C", scenario: { duration_ms: 1500, stimuli: noisy(300, 1500, 2.5, 0.05) }, judge: (t) => all(levelIs(t, 5, 250, 1), changes(t, 5, 300, 1500, 0)) }],
    hidden: [
      { name: "Switches off above 26 C, back on below 24 C", scenario: { duration_ms: 1200, stimuli: ramp([[300, 2.5], [500, 2.65], [700, 2.5], [900, 2.35]]) }, judge: (t) => all(levelIs(t, 5, 450, 1), levelIs(t, 5, 650, 0), levelIs(t, 5, 850, 0), levelIs(t, 5, 1100, 1)) },
      { name: "Holds at 24.3 and 25.7 C", scenario: { duration_ms: 900, stimuli: ramp([[300, 2.57], [600, 2.43]]) }, judge: (t) => all(levelIs(t, 5, 250, 1), changes(t, 5, 300, 900, 0)) },
      { name: "Starts off inside the band", scenario: { duration_ms: 400, stimuli: ramp([[0, 2.5]]) }, judge: (t) => verdict(t.level(5, 300) !== 1, `relay is ${t.level(5, 300) ? "on" : "off"}, expected off`) },
    ],
  },
  {
    id: "long-command",
    title: "Long command turns the lamp off",
    category: "Memory safety",
    report: "The lamp obeys ON and OFF. But if someone sends a long line by mistake, the lamp goes out and there is no reply, as if the board had been power cycled.",
    spec: "Serial at 9600 baud, commands end with a newline. 'ON' sets D10 HIGH and replies 'OK'. 'OFF' sets it LOW and replies 'OK'. Any other line, of any length, gets exactly one 'ERR' reply and changes nothing.",
    wiring: "D10: lamp, active high.",
    probe: 10, bench: [],
    buggy: `const byte LAMP = 10;

struct {
  byte length;
  char text[8];
  byte lampPin;
} line;

void handle() {
  if (strcmp(line.text, "ON") == 0) {
    digitalWrite(line.lampPin, HIGH);
    Serial.println("OK");
  } else if (strcmp(line.text, "OFF") == 0) {
    digitalWrite(line.lampPin, LOW);
    Serial.println("OK");
  } else {
    Serial.println("ERR");
  }
}

void setup() {
  Serial.begin(9600);
  line.lampPin = LAMP;
  pinMode(LAMP, OUTPUT);
  digitalWrite(LAMP, LOW);
}

void loop() {
  if (!Serial.available()) return;
  char c = Serial.read();
  if (c == '\\n') {
    line.text[line.length] = 0;
    handle();
    line.length = 0;
  } else {
    line.text[line.length++] = c;
  }
}
`,
    reference: `const byte LAMP = 10;

struct {
  byte length;
  char text[8];
  byte lampPin;
  bool overflow;
} line;

void handle() {
  if (!line.overflow && strcmp(line.text, "ON") == 0) {
    digitalWrite(line.lampPin, HIGH);
    Serial.println("OK");
  } else if (!line.overflow && strcmp(line.text, "OFF") == 0) {
    digitalWrite(line.lampPin, LOW);
    Serial.println("OK");
  } else {
    Serial.println("ERR");
  }
}

void setup() {
  Serial.begin(9600);
  line.lampPin = LAMP;
  pinMode(LAMP, OUTPUT);
  digitalWrite(LAMP, LOW);
}

void loop() {
  if (!Serial.available()) return;
  char c = Serial.read();
  if (c == '\\n') {
    line.text[line.length] = 0;
    handle();
    line.length = 0;
    line.overflow = false;
  } else if (line.length < sizeof(line.text) - 1) {
    line.text[line.length++] = c;
  } else {
    line.overflow = true;
  }
}
`,
    visible: [
      { name: "ON and OFF work", scenario: { duration_ms: 500, stimuli: [{ at_ms: 100, type: "serial", text: "ON\n" }, { at_ms: 300, type: "serial", text: "OFF\n" }] }, judge: (t) => all(levelIs(t, 10, 250, 1), levelIs(t, 10, 450, 0), replies(t, ["OK", "OK"])) },
      { name: "Lamp stays on after a long line", scenario: { duration_ms: 600, stimuli: [{ at_ms: 100, type: "serial", text: "ON\n" }, { at_ms: 300, type: "serial", text: "PLEASE TURN IT OFF\n" }] }, judge: (t) => all(levelIs(t, 10, 550, 1), replies(t, ["OK", "ERR"])) },
    ],
    hidden: [
      { name: "Boundary lengths", scenario: { duration_ms: 900, stimuli: [{ at_ms: 100, type: "serial", text: "ABCDEFG\n" }, { at_ms: 250, type: "serial", text: "ABCDEFGH\n" }, { at_ms: 400, type: "serial", text: "ABCDEFGHI\n" }, { at_ms: 600, type: "serial", text: "ON\n" }] }, judge: (t) => all(replies(t, ["ERR", "ERR", "ERR", "OK"]), levelIs(t, 10, 850, 1)) },
      { name: "300 characters, then OFF", scenario: { duration_ms: 1000, stimuli: [{ at_ms: 100, type: "serial", text: "ON\n" }, { at_ms: 200, type: "serial", text: "x".repeat(300) + "\n" }, { at_ms: 700, type: "serial", text: "OFF\n" }] }, judge: (t) => all(levelIs(t, 10, 650, 1), levelIs(t, 10, 950, 0), replies(t, ["OK", "ERR", "OK"])) },
      { name: "Valid word inside a long line is rejected", scenario: { duration_ms: 600, stimuli: [{ at_ms: 100, type: "serial", text: "ABCDEFGHON\n" }, { at_ms: 300, type: "serial", text: "ONABCDEFGH\n" }] }, judge: (t) => all(replies(t, ["ERR", "ERR"]), changes(t, 10, 50, 600, 0)) },
    ],
  },
];

export const cases: Case[] = [...basic, ...hardCases];

function volts(v: number) {
  return {
    name: `Reads ${v} V`, scenario: { duration_ms: 500, stimuli: ramp([[0, v]]) },
    judge: (t: import("../src/sim.ts").Trace) => {
      const line = firstLine(t, /^mV=/, 100)?.text;
      return verdict(!!line && /^mV=\d+$/.test(line) && Math.abs(Number(line.slice(3)) - v * 1000) <= 10, `printed ${JSON.stringify(line ?? null)}, expected mV=${v * 1000} within 10`);
    },
  };
}
function celsius(c: number, alarm: 0 | 1) {
  return {
    name: `Reads ${c} C`, scenario: { duration_ms: 400, stimuli: [{ at_ms: 0, type: "tmp102" as const, celsius: c }] },
    judge: (t: import("../src/sim.ts").Trace) => all(says(t, new RegExp(`^C=${Math.trunc(c) || 0}$`)), alarm ? levelIs(t, 7, 350, 1) : verdict(t.level(7, 350) !== 1, `alarm is ${t.level(7, 350) ? "on" : "off"}, expected off`)),
  };
}
function chime(t: import("../src/sim.ts").Trace, at: number[], end: number) {
  const e = t.edges(9, 10, end), ups = e.filter((x) => x.level), downs = e.filter((x) => !x.level);
  const pulses = ups.map((u, i) => ({ start: u.ms, width: (downs[i]?.ms ?? end) - u.ms }));
  const dings = t.lines().filter((l) => l.text === "DING").length;
  return verdict(pulses.length === at.length && dings === at.length && pulses.every((p, i) => p.start - at[i]! >= 0 && p.start - at[i]! <= 20 && Math.abs(p.width - 100) <= 3),
    `${pulses.length} pulses [${pulses.map((p) => `${p.start.toFixed(1)} ms for ${p.width.toFixed(1)} ms`).join(", ")}], ${dings} DING lines, expected ${at.length}`);
}
function counts(t: import("../src/sim.ts").Trace, at: number[]) {
  const l = t.lines();
  return verdict(l.length === at.length && l.every((x, i) => x.text === `count=${i + 1}` && x.ms >= at[i]! && x.ms <= at[i]! + 70),
    `printed ${JSON.stringify(l.map((x) => `${x.text} at ${x.ms.toFixed(0)} ms`))}, expected ${at.length} count line(s), one shortly after each press at ${at.join(", ")} ms`);
}
function replies(t: import("../src/sim.ts").Trace, want: string[]) {
  const got = t.lines().map((l) => l.text);
  return verdict(JSON.stringify(got) === JSON.stringify(want), `replies ${JSON.stringify(got.slice(0, 8))}, expected ${JSON.stringify(want)}`);
}
function ramp(points: [number, number][]) {
  return points.map(([at_ms, v]) => ({ at_ms, type: "analog" as const, channel: 0, volts: v }));
}
/** Deterministic alternating noise around a level. */
function noisy(from: number, to: number, mid: number, amp: number) {
  const pts: [number, number][] = [];
  for (let ms = from, i = 0; ms < to; ms += 37, i++) pts.push([ms, mid + amp * [1, -1, 0.4, -0.6][i % 4]!]);
  return ramp(pts);
}
