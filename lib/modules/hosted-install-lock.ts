/**
 * Module installs on a hosted platform (Vercel, Cloudflare) read package.json
 * from the GitHub branch and commit on top of the commit they read
 * (app/api/modules/download). Two installs in flight at once would build on
 * the same commit, and GitHub refuses the second one's branch update (it is
 * never forced). This lock runs them one after another within a server
 * process — on Cloudflare that is every request, since one container serves
 * the install. Separate Vercel function instances don't share it; there the
 * refused update reaches the user as "install the module again"
 * (lib/modules/github-sync.ts).
 */

let tail: Promise<void> = Promise.resolve()
let holders = 0

/** True while another hosted install holds the lock or is waiting for it. */
export function isHostedInstallLockBusy(): boolean {
  return holders > 0
}

/** Wait for the lock. Call the returned function to release it; extra calls are ignored. */
export async function acquireHostedInstallLock(): Promise<() => void> {
  holders++
  const previous = tail
  let open!: () => void
  tail = new Promise<void>((resolve) => {
    open = resolve
  })
  await previous
  let released = false
  return () => {
    if (released) return
    released = true
    holders--
    open()
  }
}
