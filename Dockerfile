FROM node:22.22.0-bookworm-slim AS base
WORKDIR /srv/yahaha
COPY package.json ./

FROM base AS app
COPY package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --cache /tmp/yahaha-npm \
    && rm -rf /tmp/yahaha-npm \
    && install -d -o node -g node /data/sqlite
COPY src/ ./src/
COPY scripts/product/*.mjs ./scripts/product/
COPY scripts/product/fixtures/coastal-post/ ./scripts/product/fixtures/coastal-post/
# Match the tests/ entries in the npm test script and .dockerignore.
COPY tests/demo-seed.test.mjs \
    tests/reviewer-start.test.mjs \
    tests/admin-console.test.mjs \
    tests/play-observability.test.mjs \
    tests/play-runtime-bridge.test.mjs \
    tests/player-experience.test.mjs \
    tests/task-operations.test.mjs \
    tests/qa-comparison.test.mjs \
    tests/token-budget.test.mjs \
    tests/create-recovery.test.mjs \
    tests/create-planning.test.mjs \
    tests/admin-accounts.test.mjs \
    ./tests/
USER node
CMD ["node", "src/server.js"]

FROM base AS runtime
COPY src/probe.js src/runtime.js src/v2-document.js ./src/
COPY src/web/game-runtime.js src/web/scene-contract.js src/web/v2-frame.js ./src/web/
USER node
CMD ["node", "src/runtime.js"]

FROM base AS browser-qa
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o node -g node /run/yahaha-qa \
    && install -m 0600 -o node -g node /dev/null /run/yahaha-qa/.owner
COPY src/v2-browser.js src/v2-document.js src/v2-qa-worker.js src/v2-queue.js ./src/
COPY src/web/runtime-entry.js src/web/v2-contract.js src/web/v2-frame.js ./src/web/
USER node
CMD ["node", "src/v2-qa-worker.js"]

FROM base AS create-media
# Bookworm's ffmpeg package supplies both binaries and tracks Debian updates.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o node -g node /run/yahaha-media \
    && install -m 0600 -o node -g node /dev/null /run/yahaha-media/.owner
COPY src/create-media.js src/create-media-worker.js src/create-media.e2e.js ./src/
USER node
RUN /usr/bin/ffmpeg -version && /usr/bin/ffprobe -version
CMD ["node", "src/create-media-worker.js"]

FROM alpine:3.23 AS objects
RUN apk add --no-cache 'minio~0.20251015.172955' \
    && install -d -m 0750 -o 65532 -g 65532 /data
USER 65532:65532
ENTRYPOINT ["/usr/bin/minio"]

FROM alpine:3.23 AS storage-init
# Alpine packages the MinIO client as mcli. The initializer invokes mc by absolute path.
RUN apk add --no-cache nodejs 'minio-client~0.20250813.083541' \
    && test -x /usr/bin/mcli \
    && mcli_owner="$(apk info --who-owns /usr/bin/mcli)" \
    && printf '%s\n' "$mcli_owner" | grep -E '(^|[[:space:]])minio-client-[0-9]' \
    && mkdir -p /usr/local/bin \
    && ln -s /usr/bin/mcli /usr/local/bin/mc \
    && addgroup -S yahaha-init \
    && adduser -S -D -H -h /nonexistent -G yahaha-init yahaha-init
WORKDIR /srv/yahaha
COPY package.json ./
COPY src/storage-init.js ./src/
USER yahaha-init:yahaha-init
CMD ["node", "src/storage-init.js"]
