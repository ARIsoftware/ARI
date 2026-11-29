"use client"

import { useState, useEffect, useCallback } from "react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useToast } from "@/hooks/use-toast"
import { GitBranch } from "lucide-react"
import { CodeBlock } from "@/app/welcome/components/code-block"

export function GitTab(): React.ReactElement {
  const { toast } = useToast()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [hasToken, setHasToken] = useState(false)
  const [githubToken, setGithubToken] = useState("")
  const [githubRepoOwner, setGithubRepoOwner] = useState("")
  const [githubRepoName, setGithubRepoName] = useState("")
  const [clearTokenOnSave, setClearTokenOnSave] = useState(false)
  const [tokenDirty, setTokenDirty] = useState(false)
  const [isVercelDeployment, setIsVercelDeployment] = useState(false)
  const [isCloudflareDeployment, setIsCloudflareDeployment] = useState(false)

  const TOKEN_MASK = "••••••••••••••"

  const loadConfig = useCallback(async () => {
    try {
      const res = await fetch("/api/settings/github")
      if (res.ok) {
        const data = await res.json()
        setHasToken(!!data.hasToken)
        setGithubRepoOwner(data.repoOwner ?? "")
        setGithubRepoName(data.repoName ?? "")
        setIsVercelDeployment(data.platform === "vercel")
        setIsCloudflareDeployment(data.platform === "cloudflare")
      }
    } catch (err) {
      console.error("Failed to load GitHub config:", err)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadConfig()
  }, [loadConfig])

  function handleClear(): void {
    setGithubToken("")
    setGithubRepoOwner("")
    setGithubRepoName("")
    setClearTokenOnSave(true)
    setTokenDirty(true)
  }

  async function handleSave(): Promise<void> {
    setSaving(true)
    try {
      const res = await fetch("/api/settings/github", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          githubToken,
          githubRepoOwner,
          githubRepoName,
          clearToken: clearTokenOnSave,
        }),
      })

      if (!res.ok) {
        const error = await res.json().catch(() => ({}))
        throw new Error(error.error || "Failed to save")
      }

      // Clear the token field after successful save so it isn't retained in memory
      setGithubToken("")
      // If a new token was submitted, mark as set
      if (githubToken.trim() !== "") {
        setHasToken(true)
      } else if (clearTokenOnSave) {
        setHasToken(false)
      }
      setClearTokenOnSave(false)
      setTokenDirty(false)

      toast({
        title: "GitHub Sync saved",
        description: "Settings have been written to .env.local.",
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to save GitHub settings"
      toast({ variant: "destructive", title: "Save failed", description: message })
    } finally {
      setSaving(false)
    }
  }

  // Shared between the localhost and Vercel layouts — creating the PAT is identical.
  const tokenInstructions = (
    <div className="rounded-xl border p-4 space-y-3">
      <p className="text-sm font-semibold">How to create the token:</p>
      <ol className="list-decimal list-inside space-y-2 text-sm text-muted-foreground leading-relaxed">
        <li>
          Go to{" "}
          <a
            href="https://github.com/settings/tokens?type=beta"
            target="_blank"
            rel="noopener noreferrer"
            className="text-blue-600 hover:underline"
          >
            github.com/settings/tokens
          </a>{" "}
          and click <strong className="text-foreground">Generate new token</strong>
        </li>
        <li>
          Set <strong className="text-foreground">Token name</strong> to something like{" "}
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">ARI Module Sync</code>
        </li>
        <li>
          Set <strong className="text-foreground">Expiration</strong> to your preference (or no expiration)
        </li>
        <li>
          Under <strong className="text-foreground">Repository access</strong>, select{" "}
          <strong className="text-foreground">Only select repositories</strong> and choose your ARI repo
        </li>
        <li>
          Click <strong className="text-foreground">Repository permissions</strong>, find{" "}
          <strong className="text-foreground">Contents</strong>, and set it to{" "}
          <strong className="text-foreground">Read and write</strong>
        </li>
        <li>
          Click <strong className="text-foreground">Generate token</strong> and copy it
        </li>
      </ol>
    </div>
  )

  if (loading) {
    return (
      <div className="space-y-6">
        <Card>
          <CardContent className="py-8">
            <p className="text-sm text-muted-foreground">Loading GitHub configuration...</p>
          </CardContent>
        </Card>
      </div>
    )
  }

  if (isCloudflareDeployment) {
    // Mirrors getGitHubConfig(): Cloudflare has no VERCEL_GIT_* fallback, so
    // sync needs the token AND the repository secrets.
    const cloudflareSyncReady = hasToken && !!githubRepoOwner && !!githubRepoName
    return (
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <GitBranch className="h-5 w-5" />
              Enable GitHub Sync <span className="text-sm font-normal text-muted-foreground">(optional)</span>
            </CardTitle>
            <CardDescription>
              When you install new modules from the Module Library, ARI commits them to the GitHub
              repository your Cloudflare deployment builds from, and Cloudflare rebuilds ARI with them
              included. This needs a Personal Access Token and your repository details, stored as secrets
              on your ARI Worker.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div
              className={`rounded-xl border p-4 ${cloudflareSyncReady ? "border-green-600/40 bg-green-500/5" : ""}`}
            >
              <p className="text-sm">
                <strong className="text-foreground">Status:</strong>{" "}
                {cloudflareSyncReady ? (
                  <span className="text-green-600">
                    GitHub Sync is enabled for {githubRepoOwner}/{githubRepoName}.
                  </span>
                ) : hasToken ? (
                  <span className="text-muted-foreground">
                    GITHUB_TOKEN is set, but GITHUB_REPO_OWNER and GITHUB_REPO_NAME are missing — GitHub
                    Sync stays off until both are added.
                  </span>
                ) : (
                  <span className="text-muted-foreground">
                    GITHUB_TOKEN is not set — module installs that need to write to your repository will
                    fail until you add it.
                  </span>
                )}
              </p>
            </div>

            {tokenInstructions}

            <div className="rounded-xl border p-4 space-y-3">
              <p className="text-sm font-semibold">Add the secrets to Cloudflare:</p>
              <ol className="list-decimal list-inside space-y-2 text-sm text-muted-foreground leading-relaxed">
                <li>
                  In the Cloudflare dashboard, open{" "}
                  <strong className="text-foreground">
                    Workers &amp; Pages → your ARI Worker → Settings → Variables and Secrets
                  </strong>
                </li>
                <li>
                  Add secrets named{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">GITHUB_TOKEN</code>,{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">GITHUB_REPO_OWNER</code>{" "}
                  and{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">GITHUB_REPO_NAME</code>
                  , plus{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">GITHUB_BRANCH</code> if
                  Cloudflare builds from a branch other than{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">main</code> (Settings →
                  Build → Branch control)
                </li>
                <li>
                  ARI restarts with the new secrets automatically on the next request
                </li>
              </ol>
              <p className="text-sm text-muted-foreground leading-relaxed">
                The container&apos;s disk is wiped on every restart, so the token can&apos;t be saved from
                this page — it must live in the Worker&apos;s secrets.
              </p>
            </div>
          </CardContent>
        </Card>
      </div>
    )
  }

  if (isVercelDeployment) {
    return (
      <div className="space-y-6">
        {/* Linked repository (auto-detected on Vercel) */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <GitBranch className="h-5 w-5" />
              Your Linked Repository
            </CardTitle>
            <CardDescription>
              This deployment is connected to the Git repository linked in your Vercel project. The
              repository owner and name are detected automatically — there is nothing to configure here.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="rounded-xl border p-4 space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">Repository Owner</p>
                  <p className="font-mono text-sm">{githubRepoOwner || "Not detected"}</p>
                </div>
                <div className="space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">Repository Name</p>
                  <p className="font-mono text-sm">{githubRepoName || "Not detected"}</p>
                </div>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Enable GitHub Sync via Vercel env vars */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <GitBranch className="h-5 w-5" />
              Enable GitHub Sync <span className="text-sm font-normal text-muted-foreground">(optional)</span>
            </CardTitle>
            <CardDescription>
              When you install new modules from the Module Library, ARI commits them to your repository so
              Vercel can rebuild with them included. To enable this, create a Personal Access Token and add
              it to your Vercel project&apos;s environment variables.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div
              className={`rounded-xl border p-4 ${hasToken ? "border-green-600/40 bg-green-500/5" : ""}`}
            >
              <p className="text-sm">
                <strong className="text-foreground">Status:</strong>{" "}
                {hasToken ? (
                  <span className="text-green-600">
                    GITHUB_TOKEN is set — GitHub Sync is enabled.
                  </span>
                ) : (
                  <span className="text-muted-foreground">
                    GITHUB_TOKEN is not set — module installs that need to write to your repository will
                    fail until you add it.
                  </span>
                )}
              </p>
            </div>

            {tokenInstructions}

            <div className="rounded-xl border p-4 space-y-3">
              <p className="text-sm font-semibold">Add the token to Vercel:</p>
              <ol className="list-decimal list-inside space-y-2 text-sm text-muted-foreground leading-relaxed">
                <li>
                  Open your Vercel project and go to{" "}
                  <strong className="text-foreground">Settings → Environment Variables</strong>
                </li>
                <li>
                  Add a variable named{" "}
                  <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">GITHUB_TOKEN</code>{" "}
                  with the token as its value (all environments)
                </li>
                <li>
                  <strong className="text-foreground">Redeploy</strong> the project so the new variable
                  takes effect
                </li>
              </ol>
              <p className="text-sm text-muted-foreground leading-relaxed">
                Vercel&apos;s filesystem is read-only, so the token can&apos;t be saved from this page —
                it must live in the project&apos;s environment variables.
              </p>
            </div>
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {/* Create Your Private Repository instructions */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <GitBranch className="h-5 w-5" />
            Create Your Private Repository
          </CardTitle>
          <CardDescription>
            Set up your own private GitHub repository. Your code pushes here, while you can still pull updates from the official ARI repo.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* Step 1: Authenticate */}
          <div className="rounded-xl border p-4 space-y-3">
            <p className="text-sm font-semibold">1. Authenticate with GitHub</p>
            <p className="text-sm text-muted-foreground leading-relaxed">
              If you haven&apos;t already, log in to GitHub via the CLI:
            </p>
            <CodeBlock language="bash" code="gh auth login" hideHeader />
          </div>

          {/* Step 2: Create private repo */}
          <div className="rounded-xl border p-4 space-y-3">
            <p className="text-sm font-semibold">2. Create your private repository</p>
            <p className="text-sm text-muted-foreground leading-relaxed">
              From your ARI project folder, run:
            </p>
            <CodeBlock
              language="bash"
              code="gh repo create my-ari --private --source=. --remote=origin --push"
              hideHeader
            />
            <p className="text-sm text-muted-foreground leading-relaxed">
              Replace{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">my-ari</code>{" "}
              with whatever you&apos;d like to name your repo.
            </p>
          </div>

          {/* Step 3: Verify */}
          <div className="rounded-xl border p-4 space-y-3">
            <p className="text-sm font-semibold">3. Verify your setup</p>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Check that both remotes are configured:
            </p>
            <CodeBlock language="bash" code="git remote -v" hideHeader />
            <p className="text-sm text-muted-foreground leading-relaxed">
              You should see both remotes:
            </p>
            <CodeBlock
              language="text"
              code={`origin    https://github.com/you/my-ari.git (fetch)
origin    https://github.com/you/my-ari.git (push)
upstream  https://github.com/ARIsoftware/ARI.git (fetch)
upstream  https://github.com/ARIsoftware/ARI.git (push)`}
              hideHeader
            />
            <ul className="space-y-1.5 text-sm text-muted-foreground leading-relaxed pt-1">
              <li>
                <strong className="text-foreground">origin</strong> = your private repo (your changes go here)
              </li>
              <li>
                <strong className="text-foreground">upstream</strong> = official ARI repo (releases come from here; update with{" "}
                <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">/ari-update</code>)
              </li>
            </ul>
          </div>
        </CardContent>
      </Card>

      {/* Enable GitHub Sync */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <GitBranch className="h-5 w-5" />
            Enable GitHub Sync <span className="text-sm font-normal text-muted-foreground">(optional)</span>
          </CardTitle>
          <CardDescription>
            When you install new modules from the Module Library, ARI can automatically commit them to your repo so they persist across rebuilds. To enable this, create a Personal Access Token and paste it below.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {tokenInstructions}

          {/* Fields */}
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="githubToken" className="text-sm font-medium">
                Personal Access Token
              </Label>
              <Input
                id="githubToken"
                type={hasToken && !tokenDirty ? "text" : "password"}
                value={hasToken && !tokenDirty ? TOKEN_MASK : githubToken}
                onChange={(e) => {
                  // First edit while showing the mask: discard the mask entirely
                  // and start from whatever the user actually typed/kept.
                  let next = e.target.value
                  if (hasToken && !tokenDirty) {
                    next = next.replace(/•/g, "")
                  }
                  setTokenDirty(true)
                  setGithubToken(next)
                  if (next !== "") setClearTokenOnSave(false)
                }}
                placeholder={hasToken ? "" : "github_pat_xxxxxxxxxxxx"}
                className="font-mono text-sm"
                disabled={loading}
                autoComplete="off"
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="githubRepoOwner" className="text-sm font-medium">
                Repository Owner
              </Label>
              <Input
                id="githubRepoOwner"
                value={githubRepoOwner}
                onChange={(e) => setGithubRepoOwner(e.target.value)}
                placeholder="your-github-username"
                className="font-mono text-sm"
                disabled={loading}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="githubRepoName" className="text-sm font-medium">
                Repository Name
              </Label>
              <Input
                id="githubRepoName"
                value={githubRepoName}
                onChange={(e) => setGithubRepoName(e.target.value)}
                placeholder="my-ari"
                className="font-mono text-sm"
                disabled={loading}
              />
            </div>

            <p className="text-sm text-red-600">
              Values entered here will be saved to your <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">.env.local</code> file.
            </p>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button
              variant="outline"
              onClick={handleClear}
              disabled={saving || loading}
            >
              Clear
            </Button>
            <Button onClick={handleSave} disabled={saving || loading}>
              {saving ? "Saving..." : "Save"}
            </Button>
          </div>
        </CardContent>
      </Card>

    </div>
  )
}
