# The Spoolify server (docs/deploy.md). Build from the repo root, because the server
# also reads config/ and the mock's seed jobs in web/:
#   docker build -f server/Dockerfile .
# Runs the real server. For the mock: docker run ... node mock-server.js
# Settings come from the environment (server/.env.example), never from the image.

# The full image has the compiler better-sqlite3 needs if it has no prebuilt binary.
FROM node:22-bookworm AS dependencies
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production SPOOLIFY_DB=/data/spoolify.db
WORKDIR /app
COPY config config
COPY web/package.json web/
COPY web/src/lib/mockJobs.js web/src/lib/
COPY server server
COPY --from=dependencies /app/server/node_modules server/node_modules
RUN mkdir /data && chown node:node /data
USER node
WORKDIR /app/server
EXPOSE 4000
# Any answer will do: the mock has no /api/health and says 404.
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s CMD \
  ["node", "-e", "fetch('http://127.0.0.1:4000/api/health').then((r) => process.exit(r.status < 500 ? 0 : 1), () => process.exit(1))"]
CMD ["node", "index.js"]
