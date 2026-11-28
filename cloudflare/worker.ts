/**
 * Cloudflare Containers entry point for ARI.
 *
 * Every request goes Worker → one Durable Object ("ari") → the ARI container
 * (`next start` on port 3000). The DO owns the container's lifecycle; the
 * logic lives in lib/cloudflare/ so it is unit-tested with the rest of ARI.
 * See wrangler.jsonc for the container/DO configuration.
 *
 * Imports must be relative (wrangler bundles this file; there is no `@/`
 * alias here) and may only reach Web-API code.
 */

import { DurableObject } from 'cloudflare:workers'
import {
  AriContainerController,
  ContainerNotReadyError,
} from '../lib/cloudflare/container-controller'
import {
  buildContainerEnv,
  containerUnavailableResponse,
  resolveInstanceType,
} from '../lib/cloudflare/container-proxy'

interface Env {
  ARI_CONTAINER: DurableObjectNamespace
  ARI_CONTAINER_INSTANCE?: string
  [key: string]: unknown
}

export class AriContainer extends DurableObject<Env> {
  private readonly controller: AriContainerController

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const container = ctx.container
    if (!container) {
      throw new Error('AriContainer has no container — check containers[] in wrangler.jsonc')
    }
    this.controller = new AriContainerController(container, ctx.storage, {
      env: buildContainerEnv(env),
      instance: resolveInstanceType(env.ARI_CONTAINER_INSTANCE),
      waitUntil: (promise) => ctx.waitUntil(promise),
      log: (message, error) => (error ? console.error(message, error) : console.log(message)),
    })
    // A deploy or secret change restarts this object but not the container:
    // restore the inactivity timeout and exit monitoring it lost.
    void ctx.blockConcurrencyWhile(() => this.controller.resume())
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.controller.handle(request)
    } catch (error) {
      console.error('ARI container unavailable', error)
      return containerUnavailableResponse(
        error instanceof ContainerNotReadyError ? error.message : 'The container failed to start.',
      )
    }
  }
}

const worker = {
  fetch(request: Request, env: Env): Promise<Response> {
    // One container serves the whole install: ARI keeps in-process state
    // (rate limits, first-run bootstrap) that assumes a single server.
    return env.ARI_CONTAINER.getByName('ari').fetch(request)
  },
}

export default worker
