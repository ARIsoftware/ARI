import { NextResponse } from 'next/server'
import { getAuthenticatedUser } from '@/lib/auth-helpers'
import { requirePermission } from '@/lib/api-helpers'
import { logger } from '@/lib/logger'
import { safeErrorResponse } from '@/lib/api-error'
import { ModuleRefreshResponseSchema } from '@/lib/openapi/app-schemas'
import { registry } from '@/lib/openapi/registry'
import { DEFAULT_SECURITY, ErrorResponseSchema } from '@/lib/openapi/common'
import { withApiLogging } from '@/lib/api-logging'
import { isManagedDeployment } from '@/lib/deployment'

registry.registerPath({
  method: 'post',
  path: '/api/modules/refresh',
  operationId: 'refreshModuleRegistry',
  summary: 'Regenerate the module registry from disk (dev only — production must redeploy)',
  tags: ['app'],
  security: DEFAULT_SECURITY,
  responses: {
    200: { description: 'Registry regenerated', content: { 'application/json': { schema: ModuleRefreshResponseSchema } } },
    401: { description: 'Unauthorized', content: { 'application/json': { schema: ErrorResponseSchema } } },
    403: { description: 'Not allowed in production', content: { 'application/json': { schema: ErrorResponseSchema } } },
    500: { description: 'Generator failed', content: { 'application/json': { schema: ErrorResponseSchema } } },
  },
})

async function handlePOST() {
  if (isManagedDeployment() || process.env.NODE_ENV === 'production') {
    return NextResponse.json(
      { error: 'Registry refresh is not available in production. Redeploy to update module registries.' },
      { status: 403 }
    )
  }

  const { user } = await getAuthenticatedUser()
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const denied = requirePermission(user, 'manage_modules', 'You do not have permission to manage modules')
  if (denied) return denied

  try {
    const { exec } = await import('child_process')
    const { promisify } = await import('util')
    const execAsync = promisify(exec)
    const { stdout, stderr } = await execAsync(
      'node scripts/generate-module-registry.js',
      { cwd: process.cwd(), timeout: 30000 }
    )

    return NextResponse.json({
      success: true,
      message: 'Module registries regenerated successfully',
      output: stdout,
      ...(stderr ? { warnings: stderr } : {}),
    })
  } catch (error: unknown) {
    logger.error('[Module Refresh] Error:', error)
    return NextResponse.json(
      { error: safeErrorResponse(error) },
      { status: 500 }
    )
  }
}

export const POST = withApiLogging(handlePOST)
