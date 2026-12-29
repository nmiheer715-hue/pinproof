FROM node:24-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl bzip2 && rm -rf /var/lib/apt/lists/*
# Same compiler and core as the Arduino IDE, pinned by the checksums in Arduino's package index.
RUN set -eu; \
  curl -fsSL -o gcc.tar.bz2 "https://downloads.arduino.cc/tools/avr-gcc-7.3.0-atmel3.6.1-arduino7-x86_64-pc-linux-gnu.tar.bz2"; \
  echo "bd8c37f6952a2130ac9ee32c53f6a660feb79bee8353c8e289eb60fdcefed91e  gcc.tar.bz2" | sha256sum -c -; \
  curl -fsSL -o core.tar.bz2 "https://downloads.arduino.cc/cores/staging/avr-1.8.8.tar.bz2"; \
  echo "a234c2a43dcd01ce54be665806f183b8e6ec4e966d2e3e0c3358b63023d6390c  core.tar.bz2" | sha256sum -c -; \
  mkdir -p /opt/avr-gcc /opt/ArduinoCore-avr; \
  tar -xjf gcc.tar.bz2 -C /opt/avr-gcc --strip-components=1; \
  tar -xjf core.tar.bz2 -C /opt/ArduinoCore-avr --strip-components=1; \
  rm gcc.tar.bz2 core.tar.bz2
ENV AVR_BIN=/opt/avr-gcc/bin ARDUINO_AVR=/opt/ArduinoCore-avr NODE_ENV=production \
    HOST=0.0.0.0 PINPROOF_EVIDENCE=/app/.cache/evidence
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
# Proves the bugs and reference fixes on this toolchain, caches the core archive and writes the traces the page shows.
RUN node --test test/*.test.ts && node src/evidence.ts && chown -R node:node /app
USER node
EXPOSE 4173
CMD ["node", "src/server.ts"]
