/**
 * Lifecycle of the ARI container behind the Cloudflare Durable Object.
 *
 * cloudflare/worker.ts is thin glue: it hands this controller the DO's
 * `ctx.container`, `ctx.storage` and env. The logic lives here so it can be
 * unit-tested with fakes (the interfaces below mirror the parts of
 * @cloudflare/workers-types' `Container` this code uses).
 *
 * Behaviour (Cloudflare `durable_object` scheduling policy):
 * - start(): returns before the app listens, so readiness is polled.
 * - A DO restart (every deploy, every secret change) loses the inactivity
 *   timeout and monitor(); `resume()` re-applies both when the container is
 *   still running. Without a timeout Cloudflare stops the container shortly
 *   after the DO goes idle.
 * - A running container keeps its startup environment, size and image: a
 *   new secret, a changed ARI_CONTAINER_INSTANCE or a rebuilt image (module
 *   install) does NOT restart it. The first request after a DO restart
 *   compares them and restarts it when stale; a failed comparison is retried
 *   on the next request.
 */

import {
  buildForwardRequest,
  containerConfigHash,
  type ContainerInstanceType,
} from './container-proxy'

/** The subset of the workers-types `Container` API used here. */
export interface ContainerHandle {
  readonly running: boolean
  readonly images: Record<string, string>
  start(options: {
    image: string
    instance: ContainerInstanceType
    enableInternet: boolean
    env: Record<string, string>
  }): void
  destroy(): Promise<void>
  inspect(): Promise<{ image?: string } | null>
  monitor(): Promise<void>
  setInactivityTimeout(durationMs: number): Promise<void>
  getTcpPort(port: number): {
    fetch(input: Request | string, init?: RequestInit): Promise<Response>
  }
}

/** The subset of DurableObjectStorage used here. */
export interface KeyValueStore {
  get<T>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
}

export interface ControllerOptions {
  env: Record<string, string>
  instance: ContainerInstanceType
  /** Key under `wrangler.jsonc` containers[].images. */
  imageName?: string
  port?: number
  inactivityTimeoutMs?: number
  readinessTimeoutMs?: number
  readinessIntervalMs?: number
  waitUntil?: (promise: Promise<unknown>) => void
  log?: (message: string, error?: unknown) => void
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export const ARI_PORT = 3000
/** How long an idle container keeps running after its last request. */
export const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000
/** Next.js boot + setup.sql + app-role provisioning on a 1/4 vCPU instance. */
export const READINESS_TIMEOUT_MS = 180 * 1000
const READINESS_INTERVAL_MS = 250
const READINESS_PROBE_TIMEOUT_MS = 2000
const CONFIG_HASH_KEY = 'ari:container-config-hash'

export class ContainerNotReadyError extends Error {}

export class AriContainerController {
  private readonly imageName: string
  private readonly port: number
  private readonly inactivityTimeoutMs: number
  private readonly readinessTimeoutMs: number
  private readonly readinessIntervalMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private starting: Promise<void> | undefined
  private monitoring: Promise<void> | undefined
  /** Hash of env + instance size; both are fixed for the life of this instance. */
  private configHash: Promise<string> | undefined
  /**
   * Staleness (env/size/image) only changes across DO restarts, so it is
   * checked once per instance — set only after a check succeeds.
   */
  private checkedStale = false
  /** The container answered a readiness probe since it was (re)started by this instance. */
  private ready = false
  /** The current container still needs its inactivity timeout (not set yet, or setting it failed). */
  private timeoutPending = false

  constructor(
    private readonly container: ContainerHandle,
    private readonly storage: KeyValueStore,
    private readonly options: ControllerOptions,
  ) {
    this.imageName = options.imageName ?? 'app'
    this.port = options.port ?? ARI_PORT
    this.inactivityTimeoutMs = options.inactivityTimeoutMs ?? INACTIVITY_TIMEOUT_MS
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? READINESS_TIMEOUT_MS
    this.readinessIntervalMs = options.readinessIntervalMs ?? READINESS_INTERVAL_MS
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * Call from the Durable Object constructor (inside blockConcurrencyWhile):
   * a running container survived a DO restart, so restore what didn't.
   */
  async resume(): Promise<void> {
    if (!this.container.running) return
    // Never throws: a failed blockConcurrencyWhile callback resets the
    // Durable Object. A timeout that couldn't be set is retried by handle().
    try {
      this.observeExit()
      this.timeoutPending = true
      await this.applyInactivityTimeout()
    } catch (error) {
      this.log('Could not restore the ARI container inactivity timeout', error)
    }
  }

  /** Forward one browser request to ARI, starting or restarting the container first if needed. */
  async handle(request: Request): Promise<Response> {
    this.starting ??= this.ensureReady().finally(() => {
      this.starting = undefined
    })
    await this.starting
    return this.container.getTcpPort(this.port).fetch(buildForwardRequest(request))
  }

  private async ensureReady(): Promise<void> {
    const image = this.container.images[this.imageName]
    if (!image) {
      throw new ContainerNotReadyError(
        `No container image named "${this.imageName}" — check containers[].images in wrangler.jsonc`,
      )
    }
    this.configHash ??= containerConfigHash(this.options.env, this.options.instance)
    const wantedHash = await this.configHash

    if (this.container.running && !this.checkedStale) {
      // A throw here (inspect, storage, destroy) leaves checkedStale false, so
      // the next request checks again instead of serving a stale container.
      const reason = await this.staleReason(image, wantedHash)
      if (reason) {
        this.log(`Restarting ARI container: ${reason}`)
        await this.container.destroy()
        this.ready = false
      }
    }
    this.checkedStale = true

    if (!this.container.running) {
      // The previous container's monitor settles right after it stops; wait
      // for it so the new container gets a monitor of its own.
      await this.monitoring
      this.container.start({
        image,
        instance: this.options.instance,
        enableInternet: true,
        env: this.options.env,
      })
      this.ready = false
      this.observeExit()
      // Each start needs its own timeout (resume() covers a container that
      // was already running when this instance was created).
      this.timeoutPending = true
      // Best effort: a hash that wasn't saved only costs one extra restart
      // after the next Durable Object restart.
      await this.storage
        .put(CONFIG_HASH_KEY, wantedHash)
        .catch((error: unknown) => this.log('Could not save the ARI container config hash', error))
    }
    // Retried on every request until it succeeds: without a timeout,
    // Cloudflare stops the container soon after the Durable Object goes idle.
    await this.applyInactivityTimeout()

    if (!this.ready) {
      await this.waitUntilListening()
      this.ready = true
    }
  }

  private async staleReason(image: string, wantedHash: string): Promise<string | null> {
    const info = await this.container.inspect()
    if (info?.image && info.image !== image) return 'a new image was deployed'
    const runningHash = await this.storage.get<string>(CONFIG_HASH_KEY)
    if (runningHash !== wantedHash) {
      return 'its environment (secrets or vars) or instance size changed'
    }
    return null
  }

  private async applyInactivityTimeout(): Promise<void> {
    if (!this.timeoutPending) return
    await this.container.setInactivityTimeout(this.inactivityTimeoutMs)
    this.timeoutPending = false
  }

  /** Any HTTP response counts: ARI answers `/` with a redirect, not a 200. */
  private async waitUntilListening(): Promise<void> {
    const port = this.container.getTcpPort(this.port)
    const deadline = this.now() + this.readinessTimeoutMs
    let lastError: unknown
    while (this.now() < deadline) {
      try {
        const response = await port.fetch('http://container/', {
          redirect: 'manual',
          signal: AbortSignal.timeout(READINESS_PROBE_TIMEOUT_MS),
        })
        await response.body?.cancel()
        return
      } catch (err) {
        lastError = err
      }
      if (!this.container.running) {
        throw new ContainerNotReadyError(
          'The ARI container exited while starting — see the Worker logs',
        )
      }
      await this.sleep(this.readinessIntervalMs)
    }
    throw new ContainerNotReadyError(
      `The ARI container did not start listening within ${Math.round(this.readinessTimeoutMs / 1000)}s` +
        (lastError instanceof Error ? ` (${lastError.message})` : ''),
    )
  }

  /** Called once per started (or resumed) container; never while a previous monitor is pending. */
  private observeExit(): void {
    this.monitoring = this.container
      .monitor()
      .then(() => this.log('ARI container exited'))
      .catch((error: unknown) => this.log('ARI container failed', error))
      .finally(() => {
        this.monitoring = undefined
        this.ready = false
      })
    this.options.waitUntil?.(this.monitoring)
  }

  private log(message: string, error?: unknown): void {
    this.options.log?.(message, error)
  }
}
