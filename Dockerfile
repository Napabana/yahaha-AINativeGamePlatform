FROM node:22.22.0-bookworm-slim AS base
WORKDIR /srv/yahaha
COPY package.json ./

FROM base AS app
COPY package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --cache /tmp/yahaha-npm \
    && rm -rf /tmp/yahaha-npm \
    && install -d -o node -g node /data/sqlite
COPY src/app.js src/auth.js src/config.js src/db.js src/errors.js src/http.js src/images.js src/migrate.js src/probe.js src/server.js src/storage.js src/uploads.js src/web.js ./src/
COPY src/migrations/001-accounts.sql src/migrations/002-auth-storage.sql ./src/migrations/
COPY src/web/auth.html src/web/auth.css src/web/auth-client.js ./src/web/
COPY src/foundation.test.js src/storage.test.js src/auth-storage.test.js ./src/
USER node
CMD ["node", "src/server.js"]

FROM base AS runtime
COPY src/probe.js src/runtime.js ./src/
USER node
CMD ["node", "src/runtime.js"]

FROM alpine:3.23 AS objects
RUN apk add --no-cache 'minio~0.20251015.172955' \
    && install -d -m 0750 -o minio -g minio /data
USER minio:minio
RUN touch /data/.permissions-check \
    && test -r /data/.permissions-check \
    && rm /data/.permissions-check
ENTRYPOINT ["/usr/bin/minio"]

FROM alpine:3.23 AS storage-init
RUN apk add --no-cache nodejs 'minio-client~0.20250813.083541' \
    && apk info -L minio-client | grep -Exq '/?usr/bin/mcli' \
    && test -x /usr/bin/mcli \
    && mkdir -p /usr/local/bin \
    && ln -s /usr/bin/mcli /usr/local/bin/mc \
    && addgroup -S yahaha-init \
    && adduser -S -D -H -G yahaha-init yahaha-init
WORKDIR /srv/yahaha
COPY package.json ./
COPY src/storage-init.js ./src/
USER yahaha-init:yahaha-init
CMD ["node", "src/storage-init.js"]
