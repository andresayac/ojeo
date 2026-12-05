# Dashboard platform image: builds the server and the web app, then runs
# them on a small image with production dependencies only.

FROM node:24-slim AS build
WORKDIR /app
RUN npm install -g pnpm@12.9.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json vite.config.ts vite.frame.config.ts ./
COPY src ./src
COPY web ./web
RUN pnpm run build

# slim, not alpine: the file store (DuckDB) ships native binaries built for glibc.
FROM node:24-slim
# Chromium prints dashboards as PDF for scheduled deliveries, with fonts for the
# symbols pages use (▲ ▼ ⚠ ✓). --build-arg PDF=false leaves it out (a smaller
# image; deliveries then go without the PDF).
ARG PDF=true
RUN if [ "$PDF" = "true" ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends chromium fonts-dejavu-core fonts-liberation \
      && rm -rf /var/lib/apt/lists/*; \
    fi
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4000 \
    PLUGINS_DIR=/app/plugins \
    DATA_DIR=/app/data \
    PDF_BROWSER=/usr/bin/chromium
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install -g pnpm@12.9.1 \
 && pnpm install --prod --frozen-lockfile \
 && npm uninstall -g pnpm \
 && rm -rf /root/.local/share/pnpm /root/.cache /root/.npm
COPY --from=build /app/dist ./dist
COPY plugins ./plugins
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/main.js"]
