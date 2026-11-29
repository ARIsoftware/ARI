import { describe, it, expect } from 'vitest'
import {
  acquireHostedInstallLock,
  isHostedInstallLockBusy,
} from '@/lib/modules/hosted-install-lock'

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('hosted install lock', () => {
  it('runs holders one after another, in arrival order', async () => {
    const order: string[] = []
    const releaseA = await acquireHostedInstallLock()
    expect(isHostedInstallLockBusy()).toBe(true)

    const b = acquireHostedInstallLock().then((release) => {
      order.push('b')
      return release
    })
    const c = acquireHostedInstallLock().then((release) => {
      order.push('c')
      return release
    })
    await tick()
    expect(order).toEqual([])

    releaseA()
    const releaseB = await b
    await tick()
    expect(order).toEqual(['b'])

    releaseB()
    const releaseC = await c
    expect(order).toEqual(['b', 'c'])
    releaseC()
    expect(isHostedInstallLockBusy()).toBe(false)
  })

  it('ignores a second release call', async () => {
    const release = await acquireHostedInstallLock()
    release()
    release()
    expect(isHostedInstallLockBusy()).toBe(false)
    const next = await acquireHostedInstallLock()
    expect(isHostedInstallLockBusy()).toBe(true)
    next()
    expect(isHostedInstallLockBusy()).toBe(false)
  })
})
