# One image for both services. Railway selects the process with startCommand:
#   API:    node dist/src/api/server.js
#   Worker: node dist/src/worker/worker.js

FROM node:22.20-bookworm-slim AS base
WORKDIR /app
# Chrome for Puppeteer is downloaded at install time into the app directory so it is
# copied into the runtime stage.
ENV PUPPETEER_CACHE_DIR=/app/.puppeteer-cache

# ---- build: full install, generate Prisma client, compile TypeScript ----
FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src
COPY scripts ./scripts
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

# ---- runtime ----
FROM base AS runtime
ENV NODE_ENV=production
# Shared libraries headless Chrome needs, plus fonts with the ₹ glyph (DejaVu).
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates fonts-dejavu-core fonts-liberation \
      libasound2 libatk-bridge2.0-0 libatk1.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 \
      libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 \
      libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/.puppeteer-cache ./.puppeteer-cache
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json prisma.config.ts ./
COPY --chown=node:node prisma ./prisma
USER node
EXPOSE 8080
CMD ["node", "dist/src/api/server.js"]
