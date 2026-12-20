# syntax=docker/dockerfile:1
# One Dockerfile, three images (selected with `target:` in docker-compose.yml):
#   web     nginx serving the built dashboard and proxying /api, /ws, /artifacts, /demo to the API
#   api     Node.js REST API + WebSocket hub (no browsers)
#   worker  Playwright worker: executes runs and renders PDF reports (Chromium, Firefox, WebKit)

# Must equal the "playwright" version pinned in server/package.json - the worker build fails otherwise.
ARG PLAYWRIGHT_VERSION=1.66.1
ARG NODE_IMAGE=node:24-bookworm-slim
# uid/gid of "pwuser" in the Playwright image. The API runs with the same ids so both containers can read and
# write the shared artifacts volume (checked at build time in the worker stage).
ARG APP_UID=1001

# ---- build: install, compile server (tsc) and dashboard (vite) ------------------
FROM ${NODE_IMAGE} AS build
WORKDIR /app
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
COPY cli/package.json cli/
RUN npm ci
COPY . .
# Workspace deps that could not be hoisted (version conflicts) live in server/node_modules - keep the dir for COPY
RUN npm run build && npm prune --omit=dev && mkdir -p server/node_modules

# ---- web: static dashboard + reverse proxy ---------------------------------------
FROM nginx:1.29-alpine AS web
# Rendered by the nginx entrypoint with envsubst (API_INTERNAL_URL) into /etc/nginx/conf.d/default.conf
COPY docker/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=build /app/web/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s CMD wget -q -O /dev/null http://127.0.0.1/nginx-health || exit 1

# ---- api: REST API + WebSocket hub (no browsers) --------------------------------
FROM ${NODE_IMAGE} AS api
ARG APP_UID
WORKDIR /app
ENV NODE_ENV=production \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/package.json ./server/
COPY --from=build /app/server/node_modules ./server/node_modules
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/cli ./cli
RUN groupadd -g ${APP_UID} qualityhub && useradd -u ${APP_UID} -g qualityhub -M -s /usr/sbin/nologin qualityhub \
 && mkdir -p /data/artifacts && chown -R qualityhub:qualityhub /data
USER qualityhub
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/dist/index.js"]

# ---- worker: official Playwright image (browsers + system deps) ------------------
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble AS worker
ARG PLAYWRIGHT_VERSION
ARG APP_UID
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/package.json ./server/
COPY --from=build /app/server/node_modules ./server/node_modules
COPY --from=build /app/server/dist ./server/dist
# Fail the build if the image tag and the installed playwright package drift apart
# (a mismatch makes Playwright look for browser builds that are not in the image).
RUN node -e "const v=require('./node_modules/playwright/package.json').version; \
  if (v !== process.env.PLAYWRIGHT_VERSION) { console.error('playwright '+v+' in package-lock.json, but the image is v'+process.env.PLAYWRIGHT_VERSION+' - update PLAYWRIGHT_VERSION in the Dockerfile'); process.exit(1); }"
# git: "Repo audit" test cases clone the environment's repository (the repository's code is never executed)
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
RUN [ "$(id -u pwuser):$(id -g pwuser)" = "${APP_UID}:${APP_UID}" ] \
 || { echo "pwuser is $(id -u pwuser):$(id -g pwuser), expected ${APP_UID} - update APP_UID in the Dockerfile"; exit 1; } \
 && mkdir -p /data/artifacts && chown -R pwuser:pwuser /data
USER pwuser
# Heartbeat file written by the worker every 10s (see server/src/worker.ts)
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD node -e "process.exit(Date.now()-require('fs').statSync('/tmp/qh-worker-heartbeat').mtimeMs<30000?0:1)"
CMD ["node", "server/dist/worker.js"]
