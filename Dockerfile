# Routy gateway image. Used by docker-compose.yml (Routy + Postgres in one command); see
# docs/BETA_TESTING.md. Also the Routy Cloud image on Cloud Run, which sets PORT (docs/CLOUD.md).
# Build context: the repository root.

FROM node:24-alpine AS base
WORKDIR /app
RUN npm install -g pnpm@12 && npm cache clean --force
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# Compile TypeScript to dist/.
FROM base AS build
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# Runtime dependencies only.
FROM base AS deps
RUN pnpm install --frozen-lockfile --prod --ignore-scripts

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4000
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY drizzle ./drizzle
COPY config ./config
COPY docker/entrypoint.mjs ./docker/entrypoint.mjs
USER node
EXPOSE 4000
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "docker/entrypoint.mjs"]
