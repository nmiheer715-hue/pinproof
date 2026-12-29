# PinProof

AI agents that repair broken Arduino firmware and prove the fix on a simulated board.

**Live site:** https://pinproof-kshe.onrender.com (a free server, so the first load can take about a minute)

Give PinProof a bug report, a spec and a broken sketch. A **Repairer** agent reproduces the bug on a cycle-level ATmega328P simulator, then edits the code. A **Skeptic** agent, which did not write the fix and cannot edit it, tries to break it. Finally a gate that neither agent controls rebuilds the sketch and runs checks the agents were never shown.

The simulator can start the board's clock at any uptime. The first ticket is a bug that takes 49.7 days to appear; PinProof reproduces it in three simulated seconds.

## How it works

```
bug report + spec + sketch
        |
   Repairer  -- simulate / edit / run_checks / submit
        |  submit is refused unless the visible checks pass
   Skeptic   -- simulate / report
        |  a rejection goes back to the Repairer, for up to two rounds
     Gate    -- clean rebuild, visible checks + hidden checks
        |
  fixed / not fixed, with pin traces from before and after
```

- **Real compiler:** sketches build with `avr-gcc` 7.3 and the Arduino AVR core 1.8.8.
- **Real timing:** [avr8js](https://github.com/wokwi/avr8js) runs the firmware. PinProof records every pin change and serial byte, and models a TMP102 sensor on the I2C bus.
- **Hard to game:** agents can only edit the sketch. Hidden checks are never put in a prompt, and their result is never fed back.

| When this happens | PinProof does this |
|---|---|
| The model sends malformed tool input | Validates it, returns an error, does not run it |
| A fix is submitted too early | Refuses it and returns the failing evidence |
| A run goes on too long | Stops at 24 Repairer turns or 10 Skeptic turns per round, 10 minutes, or about $1 |
| The model tries to read files through `#include` or assembler | Refuses to compile |
| The API is rate limited or down | The SDK retries, then the run ends with a clear reason |

## Run it

Needs Node 24 and the Arduino AVR toolchain. If the Arduino IDE has installed the "Arduino AVR Boards" package on Windows, it is found automatically. Elsewhere set `AVR_BIN` and `ARDUINO_AVR`, or use the Dockerfile.

```
npm ci
npm test          # no model needed
npm start         # http://localhost:4173
```

To run repairs through a Claude Code that is already signed in on your own machine, with no API key:

```
node src/bench.ts --claude-code --only seven-weeks
```

This uses your plan's allowance and is only for local runs. The agents get PinProof's tools and nothing else: no shell, no file access, no user settings.

Live repairs on the web page need Claude API access:

```
ant auth login    # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
PINPROOF_LIVE=1 npm start
npm run bench     # runs all ten tickets, stops starting new ones after $5
```

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Turns live repairs on |
| `PINPROOF_ACCESS_CODE` | Visitors must enter this to start a live repair |
| `PINPROOF_DAILY_RUNS` | Live repairs per day, default 20 |
| `PINPROOF_RUN_USD` | Spending limit per repair, default 1 |
| `PINPROOF_RECORD` | Saves live repairs for replay |

## Deploy

The Dockerfile downloads the pinned compiler and Arduino core, runs all the tests, and writes the traces the page shows, so a build fails if any ticket or reference fix stops behaving. `render.yaml` describes a free Render web service that uses it. Without an API key the site serves the board traces and recorded repairs, and live repairs stay off.

## Results

Claude Opus 5.6, run through Claude Code on 30 December 2026, one run per ticket: **10 of 10 fixed**, each on the first round. Repairs took 43 to 86 seconds and $1.42 in total at API list prices.

| Ticket | Result | Hidden checks | Seconds |
|---|---|---|---|
| `seven-weeks` | fixed | 3/3 | 78 |
| `lost-wakeup` | fixed | 3/3 | 60 |
| `wont-build` | fixed | 3/3 | 61 |
| `voltmeter` | fixed | 5/5 | 69 |
| `bouncy-counter` | fixed | 3/3 | 63 |
| `freezer-alarm` | fixed | 5/5 | 67 |
| `deaf-button` | fixed | 3/3 | 86 |
| `wrong-pitch` | fixed | 2/2 | 43 |
| `chattering-relay` | fixed | 3/3 | 66 |
| `long-command` | fixed | 3/3 | 65 |

How to read this:

- These are small sketches with well-known kinds of bug, and each was run once. A perfect score here says the set is too easy to show where the system fails.
- The Skeptic accepted every first fix, so these runs do not show that it improves results. The tests show that a rejection is handled correctly.
- Every run is kept in `runs/summary.json`, and the page replays the first completed run of each ticket.

## What the tests prove

`npm test` checks the benchmark itself: every seeded bug fails a visible check, and every reference fix passes all visible and hidden checks. It also uses a scripted stand-in for the model to test the orchestration, including that a fix which special-cases the visible checks is caught.

## Limits

- One board (Arduino Uno), with ten small sketches written for this project. Results will not carry over directly to large codebases.
- Simulation does not cover electrical faults, real sensor noise or other chips.
- Hidden checks sample the spec. Passing them is strong evidence, not a formal proof.

## Related work

Compile-and-simulate loops for embedded agents are an active area: see [EmbedGym](https://arxiv.org/pdf/2611.21845), [EmbedAgent](https://arxiv.org/pdf/2506.11003v3), [Embedded Arena](https://arxiv.org/html/2606.16190) and [NexHacks](https://github.com/StefVuck/NexHacks). PinProof focuses on repairing existing firmware, adversarial review, and acceptance checks held back from the agents.

## Credits

[avr8js](https://github.com/wokwi/avr8js) (MIT), [Anthropic TypeScript SDK](https://github.com/anthropics/anthropic-sdk-typescript) (MIT), [Zod](https://github.com/colinhacks/zod) (MIT), [Arduino AVR core](https://github.com/arduino/ArduinoCore-avr) (LGPL 2.1), and avr-gcc (GPL). Built with help from Claude Code.
