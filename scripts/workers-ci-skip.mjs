#!/usr/bin/env node
/**
 * Build guard for Cloudflare Workers Builds.
 *
 * The "Deploy to Cloudflare" button pre-fills the project's build command
 * from package.json ("pnpm run build"), and Workers Builds runs it on the
 * build host before `wrangler deploy`. For ARI that would be a full, wasted
 * Next.js build: the real one happens inside the Docker image that
 * `wrangler deploy` builds (Dockerfile). package.json runs this first:
 *
 *   "build": "node scripts/workers-ci-skip.mjs || next build"
 *
 * Exit 0 (skip the rest) only under Workers Builds, which sets WORKERS_CI=1,
 * after recording WORKERS_CI_COMMIT_SHA in .ari-build-commit for the image.
 * Exit 1 everywhere else — local, Vercel, GitHub Actions and the Docker build
 * itself never set it — so the normal build runs unchanged.
 */

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

if (process.env.WORKERS_CI === '1') {
  // The image build has no .git, so hand it the commit Workers Builds is
  // deploying (next.config.mjs reads it for the version shown in ARI).
  const sha = process.env.WORKERS_CI_COMMIT_SHA
  if (sha && /^[0-9a-f]{7,40}$/i.test(sha)) {
    writeFileSync(resolve(process.cwd(), '.ari-build-commit'), `${sha}\n`)
  }
  console.log(
    '[build] Skipped on Cloudflare Workers Builds: ARI is built inside its container image by `wrangler deploy`.',
  )
  process.exit(0)
}
process.exit(1)
