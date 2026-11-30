"use client"

import { useState, useEffect } from 'react'
import { authClient } from '@/lib/auth-client'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { InputOTP, InputOTPGroup, InputOTPSlot } from '@/components/ui/input-otp'
import { Shield, ArrowLeft } from 'lucide-react'
import type { BootstrapStatus } from '@/lib/types/bootstrap'
import {
  AUTH_DATABASE_UNAVAILABLE,
  AUTH_FAILURE_MESSAGES,
  AUTH_RESTART_REQUIRED,
} from '@/lib/auth-failure'

// Statuses that should NOT be cached because they're transient — the user
// can fix the underlying issue (set env vars, restart server, fix DB url)
// and the next page load should re-run bootstrap, not short-circuit on
// stale state.
const RECOVERABLE_BOOTSTRAP_STATUSES: BootstrapStatus[] = [
  'no_users',
  'install_failed',
  'no_database',
  'error',
]

interface AuthFormProps {
  mode: 'sign-in' | 'sign-up'
}

export function AuthForm({ mode }: AuthFormProps) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [twoFactorRequired, setTwoFactorRequired] = useState(false)
  const [totpCode, setTotpCode] = useState('')
  const [useBackupCode, setUseBackupCode] = useState(false)
  const [backupCode, setBackupCode] = useState('')
  const router = useRouter()

  // Trigger first-run admin bootstrap (no-op if users already exist).
  // Cached in sessionStorage so repeat visits don't re-hit the endpoint.
  useEffect(() => {
    const cached = sessionStorage.getItem('ari:bootstrap')
    if (cached === 'no_users') {
      window.location.href = '/welcome'
      return
    }
    if (cached) return

    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 3000)

    // x-ari-request marks this as ARI's own same-origin fetch — cross-origin
    // pages can't send custom headers without a CORS preflight (which these
    // routes never approve), so the server's CSRF gate accepts it regardless
    // of which hostname the install is reached through.
    fetch('/api/auth/bootstrap', {
      method: 'POST',
      headers: { 'x-ari-request': '1' },
      signal: controller.signal,
    })
      .then(res => res.json())
      .then(data => {
        if (controller.signal.aborted) return
        const status: BootstrapStatus = data.status || 'error'
        // Only cache terminal/success states. Recoverable states must NOT be
        // cached — otherwise the user is permanently blocked from retrying
        // bootstrap in this browser session.
        if (!RECOVERABLE_BOOTSTRAP_STATUSES.includes(status)) {
          sessionStorage.setItem('ari:bootstrap', status)
        }
        if (status === 'no_users') {
          window.location.href = '/welcome'
          return
        }
        if (status === 'install_failed' || status === 'no_database' || status === 'error') {
          const params = new URLSearchParams({ status })
          if (data.error) params.set('error', data.error)
          if (data.pgCode) params.set('pgCode', data.pgCode)
          window.location.href = `/setup-error?${params.toString()}`
        }
      })
      .catch(() => {
        // Timeout or network error — don't cache, allow retry on next mount
      })
      .finally(() => clearTimeout(timeout))

    return () => {
      controller.abort()
      clearTimeout(timeout)
    }
  }, [])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setError(null)
    setMessage(null)

    try {
      if (mode === 'sign-up') {
        // Sign-up is disabled for now (single user app)
        setError('Sign-up is currently disabled')
        setLoading(false)
        return
      }

      // Sign in with Better Auth
      const res = await authClient.signIn.email({
        email,
        password,
      })

      if (res.error) {
        if (res.error.status === 429) {
          setError("Too many login attempts. We've temporarily paused login attempts to keep your account safe. Please wait 5 minutes and try again.")
        } else if (res.error.code === AUTH_RESTART_REQUIRED) {
          setError(AUTH_FAILURE_MESSAGES[AUTH_RESTART_REQUIRED])
        } else if (res.error.code === AUTH_DATABASE_UNAVAILABLE || res.error.status === 500 || res.error.message?.includes('ECONNREFUSED') || res.error.message?.includes('connection')) {
          // A bare 500 is most likely the database too: once the schema check
          // has passed, Better Auth answers a lost connection with an empty 500.
          setError(AUTH_FAILURE_MESSAGES[AUTH_DATABASE_UNAVAILABLE])
        } else {
          setError('Invalid email or password')
        }
        setLoading(false)
      } else if ((res.data as any)?.twoFactorRedirect) {
        // 2FA is required — show TOTP input
        setTwoFactorRequired(true)
        setLoading(false)
      } else {
        // Redirect on success - use window.location for full page refresh
        // to ensure session cookies are properly read
        window.location.href = '/dashboard'
      }
    } catch {
      setError(AUTH_FAILURE_MESSAGES[AUTH_DATABASE_UNAVAILABLE])
      setLoading(false)
    }
  }

  const handleTotpVerify = async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await authClient.twoFactor.verifyTotp({
        code: totpCode,
      })
      if (res.error) {
        setError(res.error.message || 'Invalid code')
        setTotpCode('')
        setLoading(false)
      } else {
        window.location.href = '/dashboard'
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
      setTotpCode('')
      setLoading(false)
    }
  }

  const handleBackupCodeVerify = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!backupCode.trim()) return
    setLoading(true)
    setError(null)
    try {
      const res = await authClient.twoFactor.verifyBackupCode({
        code: backupCode.trim(),
      })
      if (res.error) {
        setError(res.error.message || 'Invalid backup code')
        setLoading(false)
      } else {
        window.location.href = '/dashboard'
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err))
      setLoading(false)
    }
  }

  // 2FA verification screen
  if (twoFactorRequired) {
    return (
      <Card className="w-full max-w-md mx-auto">
        <CardHeader className="text-center">
          <div className="flex justify-center mb-2">
            <Shield className="h-8 w-8 text-blue-500" />
          </div>
          <CardTitle>Two-Factor Authentication</CardTitle>
          <CardDescription>
            {useBackupCode
              ? 'Enter one of your backup codes'
              : 'Enter the 6-digit code from your authenticator app'
            }
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {useBackupCode ? (
            <form onSubmit={handleBackupCodeVerify} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="backup-code">Backup Code</Label>
                <Input
                  id="backup-code"
                  type="text"
                  value={backupCode}
                  onChange={(e) => setBackupCode(e.target.value)}
                  placeholder="Enter backup code"
                  disabled={loading}
                  autoFocus
                  className="font-mono"
                />
              </div>

              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              <Button type="submit" className="w-full" disabled={loading || !backupCode.trim()}>
                {loading ? 'Verifying...' : 'Verify Backup Code'}
              </Button>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="flex justify-center">
                <InputOTP
                  maxLength={6}
                  value={totpCode}
                  onChange={setTotpCode}
                  onComplete={handleTotpVerify}
                  autoFocus
                >
                  <InputOTPGroup>
                    <InputOTPSlot index={0} />
                    <InputOTPSlot index={1} />
                    <InputOTPSlot index={2} />
                    <InputOTPSlot index={3} />
                    <InputOTPSlot index={4} />
                    <InputOTPSlot index={5} />
                  </InputOTPGroup>
                </InputOTP>
              </div>

              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              <Button
                onClick={handleTotpVerify}
                className="w-full"
                disabled={loading || totpCode.length !== 6}
              >
                {loading ? 'Verifying...' : 'Verify'}
              </Button>
            </div>
          )}

          <div className="flex flex-col items-center gap-2 pt-2">
            <button
              type="button"
              onClick={() => { setUseBackupCode(!useBackupCode); setError(null) }}
              className="text-sm text-muted-foreground hover:text-foreground underline"
            >
              {useBackupCode ? 'Use authenticator app instead' : 'Use a backup code instead'}
            </button>
            <button
              type="button"
              onClick={() => { setTwoFactorRequired(false); setError(null); setTotpCode(''); setBackupCode('') }}
              className="text-sm text-muted-foreground hover:text-foreground flex items-center gap-1"
            >
              <ArrowLeft className="h-3 w-3" />
              Back to sign in
            </button>
          </div>
        </CardContent>
      </Card>
    )
  }

  return (
    <Card className="w-full max-w-md mx-auto">
      <CardHeader className="text-center">
        <CardTitle>{mode === 'sign-in' ? 'Sign In' : 'Sign Up'}</CardTitle>
        <CardDescription>
          {mode === 'sign-in'
            ? 'Enter your credentials to access your account'
            : 'Create a new account to get started'
          }
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="email">Email</Label>
            <Input
              id="email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              disabled={loading}
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              disabled={loading}
            />
          </div>

          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {message && (
            <Alert>
              <AlertDescription>{message}</AlertDescription>
            </Alert>
          )}

          <Button type="submit" className="w-full" disabled={loading}>
            {loading ? 'Loading...' : (mode === 'sign-in' ? 'Sign In' : 'Sign Up')}
          </Button>
        </form>
      </CardContent>
    </Card>
  )
}
