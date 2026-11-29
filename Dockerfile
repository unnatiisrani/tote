# The Tote server with local speech to text (whisper.cpp) and the built glasses app, for hosting
# the demo. Build the glasses app first so glasses/dist exists (README, "Host the demo").

# whisper-cli, built for any x86-64 CPU with AVX2 rather than for the build machine.
FROM node:24-bookworm-slim AS whisper
RUN apt-get update && apt-get install -y --no-install-recommends git cmake g++ make ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*
ARG WHISPER_VERSION=v1.9.6
RUN git clone --depth 1 --branch ${WHISPER_VERSION} https://github.com/ggml-org/whisper.cpp /src/whisper.cpp
WORKDIR /src/whisper.cpp
RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF \
      -DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON -DGGML_OPENMP=OFF \
      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
  && cmake --build build -j --config Release --target whisper-cli \
  && cp build/bin/whisper-cli /usr/local/bin/whisper-cli
# The English base model (148 MB), from the whisper.cpp model repository.
RUN mkdir -p /models && curl -fsSL -o /models/ggml-base.en.bin \
      https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin

FROM node:24-bookworm-slim AS deps
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
# better-sqlite3 ships prebuilt binaries; without --ignore-scripts npm tries to compile it.
RUN npm ci --no-audit --no-fund --ignore-scripts

FROM node:24-bookworm-slim
COPY --from=whisper /usr/local/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=whisper /models /models
WORKDIR /app/server
COPY --from=deps /app/server/node_modules ./node_modules
COPY server/package.json server/tsconfig.json ./
COPY server/src ./src
COPY glasses/dist /app/glasses/dist
COPY docs/try-qr.png /app/docs/try-qr.png
ENV NODE_ENV=production PORT=8080 DATABASE_PATH=/tmp/tote.db \
    STT_PROVIDER=local WHISPER_BIN=/usr/local/bin/whisper-cli WHISPER_MODEL=/models/ggml-base.en.bin \
    STATIC_DIR=/app/glasses/dist QR_PNG=/app/docs/try-qr.png
EXPOSE 8080
CMD ["node_modules/.bin/tsx", "src/index.ts"]
