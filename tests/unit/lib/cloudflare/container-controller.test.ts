import { describe, it, expect, vi } from 'vitest'
import {
  AriContainerController,
  ContainerNotReadyError,
  type ContainerHandle,
  type KeyValueStore,
} from '@/lib/cloudflare/container-controller'
import { containerConfigHash } from '@/lib/cloudflare/container-proxy'

const IMAGE = 'registry.cloudflare.com/acct/ari@sha256:new'

/** In-memory stand-in for ctx.container. */
function fakeContainer(
  opts: {
    running?: boolean
    image?: string
    images?: Record<string, string>
    /** Readiness probes that fail before the app answers. */
    failProbes?: number
    probeError?: Error
  } = {},
) {
  let running = opts.running ?? false
  let runningImage = opts.image ?? IMAGE
  let failProbes = opts.failProbes ?? 0
  let resolveMonitor: (() => void) | null = null
  const calls: string[] = []
  const forwarded: Request[] = []

  const handle: ContainerHandle = {
    get running() {
      return running
    },
    images: opts.images ?? { app: IMAGE },
    start: vi.fn((o) => {
      if (running)
        throw new Error('start() cannot be called on a container that is already running.')
      calls.push(`start:${o.instance}:${o.enableInternet}`)
      running = true
      runningImage = o.image
    }),
    destroy: vi.fn(async () => {
      calls.push('destroy')
      running = false
      resolveMonitor?.()
    }),
    inspect: vi.fn(async () => (running ? { image: runningImage } : null)),
    monitor: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveMonitor = resolve
        }),
    ),
    setInactivityTimeout: vi.fn(async () => {}),
    getTcpPort: vi.fn(() => ({
      fetch: vi.fn(async (input: Request | string) => {
        if (typeof input === 'string') {
          calls.push('probe')
          if (failProbes > 0) {
            failProbes--
            throw opts.probeError ?? new Error('connection refused')
          }
          return new Response(null, { status: 307 })
        }
        forwarded.push(input)
        return new Response('from ari')
      }),
    })),
  }
  return {
    handle,
    calls,
    forwarded,
    exit: () => {
      running = false
      resolveMonitor?.()
    },
  }
}

function memoryStore(
  initial: Record<string, unknown> = {},
): KeyValueStore & { data: Record<string, unknown> } {
  const data = { ...initial }
  return {
    data,
    get: async <T>(key: string) => data[key] as T | undefined,
    put: async <T>(key: string, value: T) => {
      data[key] = value
    },
  }
}

const ENV = { DATABASE_URL: 'postgres://x', ARI_DEPLOYMENT_TARGET: 'cloudflare' }
const noSleep = () => Promise.resolve()

function controller(c: ReturnType<typeof fakeContainer>, store = memoryStore(), extra = {}) {
  return new AriContainerController(c.handle, store, {
    env: ENV,
    instance: 'basic',
    sleep: noSleep,
    ...extra,
  })
}

const req = () =>
  new Request('https://ari.example.workers.dev/tasks', {
    headers: { 'cf-connecting-ip': '203.0.113.7' },
  })

describe('AriContainerController', () => {
  it('starts a stopped container with internet, the env and the image, then forwards', async () => {
    const c = fakeContainer({ failProbes: 2 })
    const store = memoryStore()
    const waitUntil = vi.fn()
    const ctl = controller(c, store, { waitUntil })

    const res = await ctl.handle(req())

    expect(await res.text()).toBe('from ari')
    expect(c.handle.start).toHaveBeenCalledWith({
      image: IMAGE,
      instance: 'basic',
      enableInternet: true,
      env: ENV,
    })
    expect(c.calls).toEqual(['start:basic:true', 'probe', 'probe', 'probe'])
    expect(c.handle.setInactivityTimeout).toHaveBeenCalledWith(30 * 60 * 1000)
    expect(store.data['ari:container-config-hash']).toBe(await containerConfigHash(ENV, 'basic'))
    expect(waitUntil).toHaveBeenCalledTimes(1)
    expect(c.forwarded[0].url).toBe('http://ari.example.workers.dev/tasks')
    expect(c.forwarded[0].headers.get('x-forwarded-for')).toBe('203.0.113.7')
  })

  it('shares one startup between concurrent requests and skips readiness once ready', async () => {
    const c = fakeContainer()
    const ctl = controller(c)
    await Promise.all([ctl.handle(req()), ctl.handle(req())])
    await ctl.handle(req())
    expect(c.handle.start).toHaveBeenCalledTimes(1)
    expect(c.calls.filter((x) => x === 'probe')).toHaveLength(1)
    expect(c.forwarded).toHaveLength(3)
  })

  it('keeps a running container whose image and env are current', async () => {
    const c = fakeContainer({ running: true })
    const store = memoryStore({
      'ari:container-config-hash': await containerConfigHash(ENV, 'basic'),
    })
    const ctl = controller(c, store)
    await ctl.handle(req())
    expect(c.handle.destroy).not.toHaveBeenCalled()
    expect(c.handle.start).not.toHaveBeenCalled()
  })

  it('restarts a running container after a new image was deployed', async () => {
    const c = fakeContainer({ running: true, image: 'registry.cloudflare.com/acct/ari@sha256:old' })
    const store = memoryStore({
      'ari:container-config-hash': await containerConfigHash(ENV, 'basic'),
    })
    const log = vi.fn()
    const ctl = controller(c, store, { log })
    await ctl.resume()
    await ctl.handle(req())
    expect(c.calls.slice(0, 2)).toEqual(['destroy', 'start:basic:true'])
    expect(log).toHaveBeenCalledWith(
      'Restarting ARI container: a new image was deployed',
      undefined,
    )
  })

  it('restarts a running container whose env changed (secret update)', async () => {
    const c = fakeContainer({ running: true })
    const store = memoryStore({ 'ari:container-config-hash': 'stale' })
    const ctl = controller(c, store, { log: vi.fn() })
    await ctl.handle(req())
    expect(c.handle.destroy).toHaveBeenCalledTimes(1)
    expect(c.handle.start).toHaveBeenCalledTimes(1)
    expect(store.data['ari:container-config-hash']).toBe(await containerConfigHash(ENV, 'basic'))
  })

  it('checks staleness only once per Durable Object instance', async () => {
    const c = fakeContainer({ running: true })
    const store = memoryStore({
      'ari:container-config-hash': await containerConfigHash(ENV, 'basic'),
    })
    const ctl = controller(c, store)
    await ctl.handle(req())
    await ctl.handle(req())
    expect(c.handle.inspect).toHaveBeenCalledTimes(1)
  })

  it('restarts a running container when the instance size changed', async () => {
    const c = fakeContainer({ running: true })
    const store = memoryStore({
      'ari:container-config-hash': await containerConfigHash(ENV, 'basic'),
    })
    const log = vi.fn()
    const ctl = controller(c, store, { instance: 'standard-1', log })
    await ctl.handle(req())
    expect(c.calls.slice(0, 2)).toEqual(['destroy', 'start:standard-1:true'])
    expect(log).toHaveBeenCalledWith(
      'Restarting ARI container: its environment (secrets or vars) or instance size changed',
      undefined,
    )
  })

  it('checks staleness again on the next request when a check fails', async () => {
    const c = fakeContainer({ running: true })
    const store = memoryStore({ 'ari:container-config-hash': 'stale' })
    ;(c.handle.inspect as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('rpc hiccup'))
    const ctl = controller(c, store, { log: vi.fn() })
    await expect(ctl.handle(req())).rejects.toThrow('rpc hiccup')
    await ctl.handle(req())
    expect(c.handle.inspect).toHaveBeenCalledTimes(2)
    expect(c.handle.destroy).toHaveBeenCalledTimes(1)
    expect(store.data['ari:container-config-hash']).toBe(await containerConfigHash(ENV, 'basic'))
  })

  it('sets the inactivity timeout once per start, not on every request', async () => {
    const c = fakeContainer()
    const ctl = controller(c)
    await ctl.handle(req())
    await ctl.handle(req())
    expect(c.handle.setInactivityTimeout).toHaveBeenCalledTimes(1)
  })

  it('resume() restores the timeout and monitoring only for a running container', async () => {
    const stopped = fakeContainer()
    await controller(stopped).resume()
    expect(stopped.handle.setInactivityTimeout).not.toHaveBeenCalled()
    expect(stopped.handle.monitor).not.toHaveBeenCalled()

    const running = fakeContainer({ running: true })
    await controller(running).resume()
    expect(running.handle.setInactivityTimeout).toHaveBeenCalledWith(30 * 60 * 1000)
    expect(running.handle.monitor).toHaveBeenCalledTimes(1)
  })

  it('resume() never throws (it runs inside blockConcurrencyWhile); handle() retries the timeout', async () => {
    const c = fakeContainer({ running: true })
    const failure = new Error('timeout API unavailable')
    ;(c.handle.setInactivityTimeout as ReturnType<typeof vi.fn>).mockRejectedValueOnce(failure)
    const log = vi.fn()
    const store = memoryStore({
      'ari:container-config-hash': await containerConfigHash(ENV, 'basic'),
    })
    const ctl = controller(c, store, { log })

    await expect(ctl.resume()).resolves.toBeUndefined()
    expect(log).toHaveBeenCalledWith(
      'Could not restore the ARI container inactivity timeout',
      failure,
    )
    expect(c.handle.monitor).toHaveBeenCalledTimes(1)

    await ctl.handle(req())
    expect(c.handle.setInactivityTimeout).toHaveBeenCalledTimes(2)
    expect(c.handle.start).not.toHaveBeenCalled()
  })

  it('retries a failed inactivity timeout after a start on the next request', async () => {
    const c = fakeContainer()
    const failure = new Error('timeout API unavailable')
    ;(c.handle.setInactivityTimeout as ReturnType<typeof vi.fn>).mockRejectedValueOnce(failure)
    const ctl = controller(c)

    await expect(ctl.handle(req())).rejects.toThrow(failure)
    // Monitoring was set up before the failure, so the container isn't orphaned.
    expect(c.handle.monitor).toHaveBeenCalledTimes(1)

    await ctl.handle(req())
    expect(c.handle.setInactivityTimeout).toHaveBeenCalledTimes(2)
    expect(c.handle.start).toHaveBeenCalledTimes(1)
    await ctl.handle(req())
    expect(c.handle.setInactivityTimeout).toHaveBeenCalledTimes(2)
  })

  it('keeps serving when the config hash cannot be saved', async () => {
    const c = fakeContainer()
    const failure = new Error('storage unavailable')
    const store = memoryStore()
    store.put = vi.fn(() => Promise.reject(failure))
    const log = vi.fn()
    const res = await controller(c, store, { log }).handle(req())
    expect(await res.text()).toBe('from ari')
    expect(log).toHaveBeenCalledWith('Could not save the ARI container config hash', failure)
    expect(c.handle.setInactivityTimeout).toHaveBeenCalledTimes(1)
    expect(c.handle.monitor).toHaveBeenCalledTimes(1)
  })

  it('starts again after the container exited (e.g. idle timeout)', async () => {
    const c = fakeContainer()
    const log = vi.fn()
    const ctl = controller(c, memoryStore(), { log })
    await ctl.handle(req())
    c.exit()
    await new Promise((r) => setTimeout(r, 0))
    expect(log).toHaveBeenCalledWith('ARI container exited', undefined)
    await ctl.handle(req())
    expect(c.handle.start).toHaveBeenCalledTimes(2)
    expect(c.calls.filter((x) => x === 'probe')).toHaveLength(2)
  })

  it('logs a monitor failure', async () => {
    const c = fakeContainer()
    const failure = new Error('oom')
    ;(c.handle.monitor as ReturnType<typeof vi.fn>).mockImplementationOnce(() =>
      Promise.reject(failure),
    )
    const log = vi.fn()
    await controller(c, memoryStore(), { log }).handle(req())
    await new Promise((r) => setTimeout(r, 0))
    expect(log).toHaveBeenCalledWith('ARI container failed', failure)
  })

  it('throws ContainerNotReadyError when the image is missing from the config', async () => {
    const c = fakeContainer({ images: {} })
    await expect(controller(c).handle(req())).rejects.toThrow(/No container image named "app"/)
  })

  it('throws when the app never starts listening', async () => {
    let t = 0
    const c = fakeContainer({ failProbes: 1_000, probeError: new Error('refused') })
    const ctl = controller(c, memoryStore(), {
      readinessTimeoutMs: 1000,
      readinessIntervalMs: 250,
      now: () => t,
      sleep: async (ms: number) => {
        t += ms
      },
    })
    const err = await ctl.handle(req()).catch((e) => e)
    expect(err).toBeInstanceOf(ContainerNotReadyError)
    expect(err.message).toBe('The ARI container did not start listening within 1s (refused)')
  })

  it('reports a timeout without a cause when probes fail with a non-Error', async () => {
    let t = 0
    const c = fakeContainer({ failProbes: 1_000, probeError: 'nope' as unknown as Error })
    const ctl = controller(c, memoryStore(), {
      readinessTimeoutMs: 500,
      now: () => t,
      sleep: async (ms: number) => {
        t += ms
      },
    })
    await expect(ctl.handle(req())).rejects.toThrow(
      /^The ARI container did not start listening within 1s$/,
    )
  })

  it('stops waiting as soon as the container exits during startup', async () => {
    const c = fakeContainer({ failProbes: 1_000 })
    const ctl = controller(c, memoryStore(), {
      sleep: async () => {
        throw new Error('should not sleep')
      },
    })
    ;(c.handle.getTcpPort as ReturnType<typeof vi.fn>).mockImplementation(() => ({
      fetch: async () => {
        c.exit()
        throw new Error('refused')
      },
    }))
    await expect(ctl.handle(req())).rejects.toThrow(/exited while starting/)
  })

  it('uses the defaults when optional settings are omitted', async () => {
    const c = fakeContainer()
    const ctl = new AriContainerController(c.handle, memoryStore(), {
      env: ENV,
      instance: 'standard-1',
    })
    await ctl.handle(req())
    expect(c.calls[0]).toBe('start:standard-1:true')
    expect(c.handle.getTcpPort).toHaveBeenCalledWith(3000)
  })

  it('waits between probes with real timers by default', async () => {
    const c = fakeContainer({ failProbes: 1 })
    const ctl = new AriContainerController(c.handle, memoryStore(), {
      env: ENV,
      instance: 'basic',
      readinessIntervalMs: 1,
    })
    await expect(ctl.handle(req())).resolves.toBeInstanceOf(Response)
    expect(c.calls.filter((x) => x === 'probe')).toHaveLength(2)
  })
})
