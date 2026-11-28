/**
 * Minimal ambient types for cloudflare/worker.ts — only what the Worker uses.
 *
 * Copied from the signatures in @cloudflare/workers-types (verified against
 * 5.20261127.1) instead of depending on that package, so a local ARI install
 * doesn't download Workers tooling it never uses. Wrangler bundles the Worker
 * without consulting these types; they only drive `tsc -p cloudflare`.
 */

interface ContainerStartupOptions {
  entrypoint?: string[]
  enableInternet?: boolean
  env?: Record<string, string>
  instance?: 'lite' | 'basic' | 'standard-1' | 'standard-2' | 'standard-3' | 'standard-4'
  labels?: Record<string, string>
  image?: string
}

interface ContainerInfo {
  image?: string
}

interface Container {
  readonly running: boolean
  readonly images: Record<string, string>
  start(options?: ContainerStartupOptions): void
  monitor(): Promise<void>
  destroy(error?: unknown): Promise<void>
  signal(signo: number): void
  getTcpPort(port: number): Fetcher
  setInactivityTimeout(durationMs: number | bigint): Promise<void>
  inspect(): Promise<ContainerInfo | null>
}

interface Fetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>
}

interface DurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>
  put<T>(key: string, value: T): Promise<void>
}

interface DurableObjectState {
  readonly container?: Container
  readonly storage: DurableObjectStorage
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>
  waitUntil(promise: Promise<unknown>): void
}

interface DurableObjectStub {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>
}

interface DurableObjectNamespace {
  getByName(name: string): DurableObjectStub
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException(): void
}

declare module 'cloudflare:workers' {
  export abstract class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState
    protected env: Env
    constructor(ctx: DurableObjectState, env: Env)
  }
}
