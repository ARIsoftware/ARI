# syntax=docker/dockerfile:1
#
# ARI container image, built and run by Cloudflare Containers (wrangler.jsonc,
# "Deploy to Cloudflare" button). A local install and Vercel don't use it.
#
# Cloudflare requires linux/amd64; wrangler builds for that platform itself.
# Debian (glibc) matches the native binaries in pnpm-lock.yaml
# (@node-rs/argon2-linux-x64-gnu, @img/sharp-linux-x64). Node 22 is what CI
# uses and satisfies pnpm 11's `node >=22.13`.

FROM node:22-bookworm-slim AS base
# pnpm from npm, not corepack: corepack is no longer bundled from Node 25 on.
# Keep in sync with "packageManager" in package.json.
RUN npm install -g pnpm@11.28.10 && npm cache clean --force
WORKDIR /app

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
# Dev dependencies are needed: `next build` type-checks the whole project.
RUN pnpm install --frozen-lockfile
COPY . .
# ARI_SKIP_TEST_REPORT: prebuild would otherwise run the whole Vitest suite
# (its cache is keyed on .git, which isn't in the build context).
# NEXT_PUBLIC_APP_URL is deliberately unset here: Next inlines NEXT_PUBLIC_*
# values set at build time, and on Cloudflare the URL is a runtime secret.
ENV ARI_SKIP_TEST_REPORT=1 \
    NEXT_TELEMETRY_DISABLED=1 \
    REDOCLY_TELEMETRY=off
RUN pnpm run build && rm -rf .next/cache

FROM base AS runtime
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1
# The whole built tree: ARI reads modules-core/, modules-custom/ and
# lib/generated/ from disk at runtime, and module installs resolve
# pnpm-lock.yaml with the pnpm installed above.
COPY --from=build --chown=node:node /app /app
USER node
EXPOSE 3000
# Node directly (not `pnpm start`) so SIGTERM reaches Next.js. Bind to all
# interfaces: the Durable Object connects to the container's port 3000.
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0", "-p", "3000"]
