import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import fs from 'fs'
import os from 'os'
import path from 'path'

// /api/storage/serve streams files from data/storage/{owner}/{bucket}/. A user
// may read only their own files, except in the shared buckets, and no path
// they send may reach outside their own directory. These tests run the real
// route and the real filesystem provider against a temp directory.

vi.mock('@/lib/auth-helpers', () => ({ getAuthenticatedUser: vi.fn() }))

import { GET } from '@/app/api/storage/serve/[...path]/route'
import { getAuthenticatedUser } from '@/lib/auth-helpers'

const mockAuth = vi.mocked(getAuthenticatedUser)

let dir: string

function signInAs(id: string | null) {
  mockAuth.mockResolvedValue(
    (id
      ? { user: { id, role: 'user', permissions: {} }, session: {}, withRLS: vi.fn() }
      : { user: null, session: null, withRLS: null }) as never,
  )
}

function serve(segments: string[], query = '') {
  const url = `http://localhost:3000/api/storage/serve/${segments.map(encodeURIComponent).join('/')}${query}`
  return GET(new NextRequest(url), { params: Promise.resolve({ path: segments }) })
}

function put(owner: string, bucket: string, filename: string, content: string) {
  const bucketDir = path.join(dir, 'data', 'storage', owner, bucket)
  fs.mkdirSync(bucketDir, { recursive: true })
  fs.writeFileSync(path.join(bucketDir, filename), content)
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-storage-serve-'))
  // The filesystem provider is created once, on the first request, with its
  // root under process.cwd(); keep this spy for the whole file.
  vi.spyOn(process, 'cwd').mockReturnValue(dir)
  vi.stubEnv('ARI_STORAGE_PROVIDER', '')
  put('alice', 'fitness', 'photo.jpg', 'alice-private')
  put('alice', 'documents', 'plan.pdf', 'alice-shared')
  put('bob', 'fitness', 'run.txt', 'bob-private')
})

afterAll(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  fs.rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => signInAs('bob'))

describe('GET /api/storage/serve', () => {
  it('requires a signed-in user', async () => {
    signInAs(null)
    const res = await serve(['fitness', 'run.txt'])
    expect(res.status).toBe(401)
  })

  it("serves the user's own file as a download", async () => {
    const res = await serve(['fitness', 'run.txt'])
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('bob-private')
    expect(res.headers.get('content-disposition')).toBe('attachment')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it("looks only in the requester's own directory by default", async () => {
    // Alice has fitness/photo.jpg; Bob asking for the same path gets his own (missing) file.
    const res = await serve(['fitness', 'photo.jpg'])
    expect(res.status).toBe(404)
  })

  it("refuses another user's file in a private bucket", async () => {
    const res = await serve(['fitness', 'photo.jpg'], '?owner=alice')
    expect(res.status).toBe(403)
    expect(await res.text()).not.toContain('alice-private')
  })

  it("serves another user's file in a shared bucket", async () => {
    const res = await serve(['documents', 'plan.pdf'], '?owner=alice')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('alice-shared')
  })

  it.each(['..', '../alice', 'alice/..', 'alice/fitness', '.', 'a'.repeat(129)])(
    'rejects owner %j before it becomes a directory',
    async (owner) => {
      const res = await serve(['documents', 'plan.pdf'], `?owner=${encodeURIComponent(owner)}`)
      expect(res.status).toBe(400)
    },
  )

  it.each(['..', '../alice/fitness/photo.jpg', '..\\alice\\fitness\\photo.jpg', '.hidden', 'a\0b'])(
    'rejects filename %j',
    async (filename) => {
      const res = await serve(['fitness', filename])
      expect(res.status).toBe(400)
    },
  )

  it("keeps a traversal in the bucket name inside the requester's directory", async () => {
    // Sanitized to "alicefitness", a bucket of Bob's own that doesn't exist.
    const res = await serve(['../alice/fitness', 'photo.jpg'])
    expect(res.status).toBe(404)
  })

  it.each([
    [['fitness']],
    [['..', 'alice', 'fitness', 'photo.jpg']],
    [['fitness', '..', 'photo.jpg']],
  ])('rejects a path that is not exactly bucket/filename: %j', async (segments) => {
    const res = await serve(segments)
    expect(res.status).toBe(400)
  })

  it('rejects a bucket name with nothing usable in it', async () => {
    const res = await serve(['..', 'photo.jpg'])
    expect(res.status).toBe(400)
  })
})
