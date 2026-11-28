import { createHash } from 'node:crypto'
import type { StorageProvider, BucketConfig } from './types'
import { DEFAULT_BUCKET_CONFIG } from './types'
import { LocalFilesystemProvider } from './local'
import { S3StorageProvider } from './s3'
import type { StorageConfig } from './config'
import { isManagedDeployment } from '@/lib/deployment'

export * from './types'
export { sanitizeFilename, sanitizeBucketName, validateStoredFilename } from './sanitize'
export { getMimeTypeForExtension, getDefaultLocalStorageBasePath } from './local'
export { readStorageConfig, ENV_MAP, PROVIDER_LABELS } from './config'
export type { StorageConfig } from './config'

let _filesystemProvider: StorageProvider | null = null
let _s3Provider: { provider: StorageProvider; key: string } | null = null

/**
 * Build a cache key over every StorageConfig field. Sorting keys keeps the hash stable
 * regardless of object construction order, and including all fields means new ones are
 * picked up automatically (no positional list to maintain). Hashed so raw secrets aren't
 * retained as plain object keys.
 */
function s3CacheKey(config: StorageConfig): string {
  const keys = Object.keys(config).sort() as (keyof StorageConfig)[]
  const serialized = keys.map(k => `${k}=${config[k] ?? ''}`).join('|')
  return createHash('sha256').update(serialized).digest('hex')
}

export function getStorageProvider(config: StorageConfig | string = 'filesystem'): StorageProvider {
  // Backward compat: accept a plain string (provider type)
  const providerType = typeof config === 'string' ? config : config.provider

  if (providerType === 'filesystem' || !providerType) {
    if (!_filesystemProvider) _filesystemProvider = new LocalFilesystemProvider()
    return _filesystemProvider
  }

  if (typeof config === 'string') {
    throw new Error(`Storage provider "${config}" requires full configuration. Pass the StorageConfig object.`)
  }

  // S3-compatible providers (AWS S3, Cloudflare R2, Supabase Storage S3)
  const key = s3CacheKey(config)
  if (_s3Provider && _s3Provider.key === key) return _s3Provider.provider

  let s3Config: { accessKeyId: string; secretAccessKey: string; bucket: string; region?: string; endpoint?: string }

  if (providerType === 's3') {
    if (!config.s3AccessKeyId || !config.s3SecretAccessKey || !config.s3Bucket) {
      throw new Error('AWS S3 storage requires Access Key ID, Secret Access Key, and Bucket Name. Set ARI_S3_ACCESS_KEY_ID, ARI_S3_SECRET_ACCESS_KEY, and ARI_S3_BUCKET in .env.local.')
    }
    s3Config = {
      accessKeyId: config.s3AccessKeyId,
      secretAccessKey: config.s3SecretAccessKey,
      bucket: config.s3Bucket,
      region: config.s3Region,
      endpoint: config.s3Endpoint || undefined,
    }
  } else if (providerType === 'r2') {
    if (!config.r2AccessKeyId || !config.r2SecretAccessKey || !config.r2Bucket || !config.r2AccountId) {
      throw new Error('Cloudflare R2 storage requires Account ID, Access Key ID, Secret Access Key, and Bucket Name. Set ARI_R2_ACCOUNT_ID, ARI_R2_ACCESS_KEY_ID, ARI_R2_SECRET_ACCESS_KEY, and ARI_R2_BUCKET in .env.local.')
    }
    s3Config = {
      accessKeyId: config.r2AccessKeyId,
      secretAccessKey: config.r2SecretAccessKey,
      bucket: config.r2Bucket,
      region: 'auto',
      endpoint: `https://${config.r2AccountId}.r2.cloudflarestorage.com`,
    }
  } else if (providerType === 'supabase-s3') {
    if (!config.supabaseS3AccessKeyId || !config.supabaseS3SecretAccessKey || !config.supabaseS3Bucket || !config.supabaseS3Endpoint) {
      throw new Error('Supabase Storage (S3) requires S3 Endpoint, Access Key ID, Secret Access Key, and Bucket Name. Set ARI_SUPABASE_S3_ENDPOINT, ARI_SUPABASE_S3_ACCESS_KEY_ID, ARI_SUPABASE_S3_SECRET_ACCESS_KEY, and ARI_SUPABASE_S3_BUCKET in .env.local.')
    }
    s3Config = {
      accessKeyId: config.supabaseS3AccessKeyId,
      secretAccessKey: config.supabaseS3SecretAccessKey,
      bucket: config.supabaseS3Bucket,
      region: config.supabaseS3Region || 'us-east-1',
      endpoint: config.supabaseS3Endpoint,
    }
  } else {
    throw new Error(`Unknown storage provider: "${providerType}". Supported: filesystem, s3, r2, supabase-s3`)
  }

  const provider = new S3StorageProvider(s3Config)
  _s3Provider = { provider, key }
  return provider
}

/**
 * Returns true on a hosted platform (Vercel, Cloudflare) with local filesystem
 * storage, which won't persist there.
 */
export function isStorageUnavailable(config: StorageConfig | string = 'filesystem'): boolean {
  const providerType = typeof config === 'string' ? config : config.provider
  return isManagedDeployment() && providerType === 'filesystem'
}

// Bucket config registry
const bucketConfigs = new Map<string, BucketConfig>()

export function registerBucket(name: string, config: Partial<BucketConfig>): void {
  bucketConfigs.set(name, { ...DEFAULT_BUCKET_CONFIG, ...config })
}

export function getBucketConfig(name: string): BucketConfig {
  return bucketConfigs.get(name) ?? DEFAULT_BUCKET_CONFIG
}
