# Changelog

What changed in each ARI release. `./ari update` links here when it offers a release.

Releases are tags named `X.Y.Z` on `main`. Earlier releases are described by their commits: https://github.com/ARIsoftware/ARI/tags

## Unreleased

### AI and modules

- The default Claude model is now `claude-sonnet-5-6`. The previous default, `claude-sonnet-4-5`, was retired by Anthropic on November 30, 2026, so every Claude feature failed where no model had been chosen. If you chose `claude-sonnet-4-5` yourself, pick another model in Settings → Integrations or in the module's settings.
- Today's Brief and Module Template settings can be saved again after the sidebar has been reordered. Before, saving failed with `Unrecognized key: "menuPriority"`.
- Today's Brief leaves room for models that think before they answer, and an empty reply is reported as an error. Before, "(no reply)" could be saved as the day's message.
- The module tests on `/health` no longer make Today's Brief call the AI provider and save a message written for a day with no tasks or meetings.

### Setup

- Values saved to `.env.local` from `/welcome` and Settings → Git now reach ARI exactly as typed. Before, a password, secret or URL containing `$`, `\` or `"` came back changed: `$HOME` was replaced with that variable's value, and backslashes and quotes were doubled, so an admin password like that failed at sign-in. The one mix of characters an env file can't hold (all three quote characters with a `#`, or with a space or quote at the start or end) is refused with a message instead.
- Spaces at the start or end of the admin password typed in `/welcome` are kept. Before, they were dropped from `.env.local`, and signing in with the password as typed failed.
- Saving makes `.env.local` and the backup taken before it readable only by you, also when the file was readable by others before.

### Installer

- Re-running the installer keeps a `DATABASE_URL` that points to another computer (Neon, a home server) and asks before replacing one it can't reach. Before, it switched ARI to a new, empty local database without saying so.
- Switching from Local Supabase to another database takes effect. Before, `.env.supabase.local` stayed in place and kept ARI on the old database. It is now renamed to a backup.
- A folder that holds another Node.js project is no longer taken for ARI.
- On macOS, a PostgreSQL that is already there (another Homebrew version, or Postgres.app) is used. Before, version 17 was installed next to it, on the same port. The installer also waits for PostgreSQL to finish starting.
- Node.js 22.19 or newer is required, as ARI's dependencies need it, and the installer asks before upgrading an older one. Before, version 18 was accepted and ARI then failed to start.
- On Linux, the PostgreSQL client alone is no longer taken for the server, new servers on Fedora, RHEL and openSUSE accept ARI's password login, and a new server on Arch no longer lets every local user in as a superuser without a password.
- Local Supabase can be chosen on Linux: the installer offers to install the Supabase CLI it needs.
- The installer works on Windows again. Before, it refused every folder, the default one included, with "Install path contains unsupported characters".
- Claude Code is optional. Pressing Enter at its prompt skips it, and declining no longer says it is required: ARI works with any AI assistant, or none. Before, Enter installed it.
- On Linux, pnpm, the Vercel CLI and Claude Code install where Node.js came without npm, as it does on Arch and Omarchy. Before, each failed with `npm: command not found`. pnpm now comes from the Arch repos there, and Claude Code from its native installer on every Linux. Elsewhere npm is installed first when missing, and `sudo` is used only when npm's global folder belongs to root (Node.js from the distro or NodeSource), where `npm install -g` failed before with a permission error.
- When an install with pacman fails, the installer says how to update the system first, in case pacman couldn't download the package: `omarchy update` on Omarchy, whose pacman hook refuses a direct `pacman -Syu`, and `sudo pacman -Syu` on other Arch systems.
- Re-running the installer keeps a `DATABASE_URL` that already connects exactly as it is written. Before, on macOS it was replaced with `postgresql://localhost:5432/ari`.
- A `DATABASE_URL` that refers to other variables (such as `${DB_PASSWORD}`) is kept as it is. The installer can't fill those in, so before, it could not connect with it and replaced it.
- An `ari` login the installer didn't create is never changed, even when the password in `.env.local` works for it. Before, the installer could give such a login more privileges (superuser, on PostgreSQL 14 and older).
- On PostgreSQL 15 and later, the `ari` login is explicitly not a superuser, so one created as a superuser on PostgreSQL 14 stops being one once the server is upgraded.
- On Windows, the `postgres` password the installer gives a new PostgreSQL is shown as soon as PostgreSQL is installed. Before, it was shown only once the database step had succeeded, and was lost for good when that step failed.
- `.env.local` and its backup are readable only by you after the installer updates them.
- On macOS, the installer no longer reuses an `ari` database that already holds data, such as another ARI install's. It leaves that database as it is, sets the new install up in `ari_2` (or the next free name) and says so. An empty `ari` is still used. Before, it ran its setup over the existing database and pointed the new install at it.
- The database setup question asks again when the answer isn't 1, 2, 3 or Enter. Before, any other answer, such as a stray "n", chose local PostgreSQL.
- The closing checks no longer report the dependencies as installed when `pnpm install` failed and left a partial `node_modules` folder behind, and they name the database the install actually uses.
- When `pnpm install` fails, the installer mentions that security software such as Bitdefender Safe Files can block it from writing to the install folder.

### Dependencies

- Security updates for Better Auth (now 1.7.31), es-toolkit, parse5 and postcss-selector-parser clear every open `pnpm audit` and Dependabot alert. The Better Auth advisory (GHSA-q747-mqgr-4gh7) is about signing in with a phone number, which ARI doesn't offer.

## 2.2.1

### Dependencies

- Security updates for packages installed along with ARI's own, which clear every open `pnpm audit` and Dependabot alert. Most of them only run while testing, linting or installing, and none of them handles anything a visitor sends to ARI.
  - vite 8.4.2 (was 8.3.5) fixes remote code execution through a Vite dev server reachable from the network (GHSA-p4f5-76q4-ffq7, critical). ARI's server is Next.js; Vite runs the unit tests.
  - cross-spawn 7.1.2 (was 7.0.6) fixes command and argument injection on Windows (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f).
  - minimatch 11.0.13 (was 11.0.3) fixes slow compilation of long patterns, memory growth from its pattern cache and an `escape()` mismatch (GHSA-cf2h-pxjq-68xw, GHSA-hqmv-qgp3-jx75, GHSA-c859-jr93-m5j4).
  - semver 6.3.2 and 7.8.6 (were 6.3.1 and 7.8.5) fix slow parsing of crafted version ranges (GHSA-rfgr-cjwv-66j6).

## 2.2.0

### Cloudflare

- ARI can now run on Cloudflare. A "Deploy to Cloudflare" button copies ARI into your GitHub account and runs it as a Cloudflare Container (Workers Paid plan required); the `/welcome` wizard then asks for your database, a Cloudflare API token and optionally a GitHub token, saves them as secrets on your Worker, and ARI restarts with them. Local installs work exactly as before.
- Installing a module with npm dependencies on Cloudflare commits an updated `pnpm-lock.yaml` along with `package.json`, so the rebuild that follows doesn't fail on an outdated lockfile.
- Today's Brief's Google sign-in now returns you to ARI's configured address instead of the server's internal one, which sent you to a dead `0.0.0.0:3000` page on Cloudflare.

### Installer

- On Linux and Windows, ARI now connects to PostgreSQL with its own login, `ari`, which owns the `ari` database and has a generated password. It is not a superuser on PostgreSQL 15 and later. The `postgres` password is never changed or saved. On Windows, if PostgreSQL was already installed with a password the installer doesn't know, it asks for it once (or reads `ARI_POSTGRES_PASSWORD`) instead of stopping. macOS is unchanged.
- The installer never touches an `ari` database that already holds someone else's data, or an `ari` login it didn't create; it explains what it found and stops the database step.
- A `DATABASE_URL` in `.env.local` that already connects is kept as it is, so re-running the installer doesn't change a working install.
- Re-running the installer now updates an existing `.env.local` in place, after a backup, instead of replacing it. Its `BETTER_AUTH_SECRET` is kept; before, a new one made the API keys ARI stores unreadable.
- On Windows, the "couldn't sign in to PostgreSQL" help names the PostgreSQL version and data folder actually installed instead of assuming version 17.

### Modules

- On Vercel, installing a module with npm dependencies now adds them to the `package.json` on your GitHub branch instead of the deployment's own copy. Before, a second install made before the first one's rebuild finished removed the first module's dependencies again.

### Sign-in

- When sign-in fails because ARI's database is missing columns it needs, the sign-in page now says ARI needs a restart instead of "Could not connect to database". This can happen when an update is installed while ARI is running: the new version expects database changes that ARI only applies when it starts, and until then every sign-in fails. If the message persists after a restart, the server log names the missing columns. A database that really can't be reached still shows "Could not connect to database".

### Setup

- Saving in `/welcome` now updates an existing `.env.local` in place, after a backup, instead of replacing it. Its other settings are kept, and so are its `BETTER_AUTH_SECRET` and `DATABASE_URL` (unless you type a new one). Before, saving replaced the file: a working database URL written by the installer, with its password, was lost, and a new secret made the API keys ARI stores unreadable.
- `/welcome` also keeps a `BETTER_AUTH_SECRET` or `DATABASE_URL` that comes from another file such as `.env`, instead of writing a new one (or the default local database URL) into `.env.local`, where it would take that one's place.
- An existing `DATABASE_URL` is kept only while the database mode stays the same. Switching to Local PostgreSQL writes the default local URL; switching to Supabase Cloud needs the new URL typed in.
- If ARI is running with a `BETTER_AUTH_SECRET` that no env file holds (set in the shell, or removed from `.env.local` since ARI started), saving writes that secret into `.env.local` instead of a new one, so the API keys ARI stores stay readable after a restart.
- An unreadable `.env` or `.env.development` no longer blocks saving; like Next.js, `/welcome` skips it.
- If saving fails, `/welcome` now says why (the file could not be read, backed up or written) and no longer tells you to replace an existing `.env.local` with the lines shown, which would have lost the settings not shown.

### Timeline

- The chart now ends five days after your last event instead of drawing empty days all the way to 2040. If today is later than every event, it ends five days after today. Events can still be dated up to Dec 31, 2040; the chart grows when you add a later one.

### Usage statistics

- While usage statistics are on, ARI now also sends one ping a day while it is running, with the same contents as the startup ping (date/time, ARI version, platform, account email). Before, an install that ran for weeks without a restart sent nothing in that time. Turning usage statistics off in Settings → Security stops it like the others. A startup or first-sign-in ping counts as that day's ping. ARI checks its database for this once at startup and then only when a ping is due, about once a day (while usage statistics are off, not again after startup), so a database that sleeps when idle stays asleep.
- `pnpm build` no longer sends a startup ping.
- The usage statistics ping now always reports the install's first account. On installs with several users it could report a different user's email from one startup to the next.
- Settings → Security no longer calls usage statistics "anonymous": the ping includes the account email. Its description now lists every ping ARI sends.

### Dependencies

- Next.js is now 16.4.6, which fixes seven security advisories affecting 16.4.3, all rated medium: cache leaks and cache poisoning with `'use cache'` (GHSA-mfr8-8qww-v76h, GHSA-vc7v-qv4w-wrv8, GHSA-vvgp-ww4w-46vf, GHSA-rhh4-g77r-r9qj), response injection when forwarding fetched responses (GHSA-pc58-hwjq-p385), an SVG check bypass in image optimization (GHSA-7qx7-33qx-rqx2) and HttpOnly cookie exposure on Edge routes (GHSA-f3mh-rxg3-f5g2).

## 2.1.1

### Fonts

- The sign-in page and top bar wordmark (DM Sans), the welcome dialog wordmark (Space Grotesk) and the setup pages (Montserrat) still loaded their fonts through `next/font/google`, which downloads from Google while a page compiles. On a machine that can't reach Google they silently rendered in a fallback font and the log filled with "Failed to download" warnings. They now use the self-hosted files like everything else, DM Sans is vendored too, and a test fails if `next/font/google` comes back.

### Startup

- `./ari start` now waits for the dev server to exit before exiting itself. Stopped from the ARI menu bar app, or any supervisor without a terminal, it used to exit as soon as it had forwarded the stop signal, which closed the pipe the dev server was still writing to: every log line after that appeared as an `EPIPE` crash. The stop signal now reaches the whole process tree, not only the shell in front of it; if the server has not left after eight seconds it is killed, and a second Ctrl+C stops the wait at once.

### Dependencies

- framer-motion is now `^14.8.0`. A custom module declaring that range no longer triggers a version-conflict warning at startup.

## 2.1.0

### Timeline

- The timeline now runs to Dec 31, 2040 instead of ending at Dec 31, 2026. Month labels name the year, event dates outside the current year show it, zoomed all the way out the axis shows years, and the page opens centered on today.

### Security

- Updated every dependency with a known vulnerability, including Next.js (remote code execution), Better Auth (sign-in as another user), Zod and pnpm. `pnpm audit` now reports no known vulnerabilities.
- pnpm now refuses any package version published less than 4 days ago (`minimumReleaseAge` in `pnpm-workspace.yaml`), so a compromised release has time to be caught before ARI would install it.
- Removed twelve unused packages (svix, react-resizable-panels, embla-carousel-react, drizzle-kit and eight unused Radix UI primitives) and their unused `components/ui` wrappers.

### Custom modules

Zod is now version 4, and these changes can break a custom module:

- `error.errors` is gone. Use `error.issues`.
- `required_error`, `invalid_type_error` and `errorMap` are gone. Use `error`, for example `z.enum(VALUES, { error: 'Invalid value' })`.
- `z.record(valueSchema)` now needs a key schema: `z.record(z.string(), valueSchema)`.
- `.default(x).optional()` now fills in `x` when the field is missing. Remove `.default(x)` if the field should stay empty.
- `z.string().uuid()` now rejects values that aren't real UUIDs, such as `00000000-0000-0000-0000-000000000001`.

lucide-react is now version 1, which removed brand icons such as `Github`.

### Fonts

- ARI now serves its own fonts. Your browser no longer contacts Google to load them, and they work offline.
- JetBrains Mono, IBM Plex Sans and Fira Code now load when you pick them. Before, they showed a fallback font unless you had them installed.
- ARI's security policy now blocks Google Fonts links. If a custom module or theme adds one, remove it: the fonts in ARI's font list work by name without a link. Other fonts need to be bundled with the module or theme.
- Google Sans, Google Sans Flex and Raleway are no longer loaded. Nothing in ARI used them. A custom module or theme that did will show a fallback font unless it bundles them.

### Settings

- Cohere is now an AI provider in Settings → Integrations. Add an API key and pick a model from the live list. Board of Advisors and Today's Brief can use it.

### Chat

- Stop a reply while it's being written (Stop button or Esc). What was written so far is saved.
- Replies render as formatted Markdown while they stream, with syntax-highlighted code blocks and tables.
- The conversation no longer jumps to the bottom while you scroll up during a reply. A button jumps back to the latest message.
- Regenerate the latest reply, or edit one of your messages and send it again. Editing an earlier message replaces the replies after it.
- Switch provider and model from the message box, for the current chat or as the default for new chats.
- Paste or drag images and files into a chat. Images show as thumbnails you can open.
- The message box grows as you type. New chats open a welcome screen with a greeting. "New chat" no longer creates an empty conversation.
- Shortcuts: Esc to stop, ↑ in an empty message box to edit your last message.
- Chat works with every AI provider set up in Settings → Integrations (xAI, Mistral, DeepSeek, Groq, Perplexity, Cohere, Ollama), not just OpenAI, Anthropic, Gemini and OpenRouter.
- Chat can generate images. Ask it to draw or create a picture and the image appears in the reply. It uses the chat's own provider when that one can make images (OpenAI, Gemini, xAI, OpenRouter), otherwise the first of those with a key.

### Startup

- `./ari start` is about six seconds faster when nothing has changed: the unit-test report behind the Health page is reused instead of running the whole suite on every boot. The suite still runs whenever a file changed since the last report, whenever that report had a failure, on the first start of each day, and with `ARI_FORCE_TEST_REPORT=1`.

## 2.0.12

### Licensing

- License checks now use Polar API version `2026-10`. Polar retires `2026-04` in January 2027.

## 2.0.11

### Updating

- The update command and the installer's download step now run under automated tests against real git repositories. The update logic moved out of `.ari/cli.js` into `scripts/lib/updater.js`.
- `./ari update` shows a "What's new" link when the release it offers has a changelog.
- When it refuses a named older release on a copy that uses its own version numbers, it now says that `./ari update` without a version is the command to use.
- With nobody at the keyboard, ssh is also kept from waiting on a passphrase or host-key question. Your own ssh setup (`GIT_SSH_COMMAND`, `GIT_SSH`, or `core.sshCommand`) is left as it is.
- A Git Bash window on Windows is recognised as an interactive terminal, so git can ask for credentials there.
- The startup check for a newer release does less work before `./ari start` carries on.
- A list of conflicting files that is cut off at 20 says how many more there are.

### Installing

- The installer no longer reports "Installation Complete!" when ARI was not downloaded or its dependencies were not installed. It says what is missing and exits with a failure code.
- With a named version, a path that is a file, or a folder that cannot be read, gets a clear message instead of a raw error.
- A named version that cannot be downloaded no longer blames the network; git's own message is shown.
- The remote is named `upstream` when ARI is cloned, instead of being renamed afterwards. This also works when git is configured with a different default remote name.

### Interface

- The version number is shown at the bottom of the sidebar on module submenus too, not only on the main menu.

### Project

- A pushed tag is checked by CI: it must be an annotated `X.Y.Z` tag on `main`, match `package.json`, and have an entry in this file.
- Command prompts are also kept in `.codex/prompts/`.
- `@redocly/cli` updated to 1.34.20 (GHSA-657c-g7qc-r9j2, development only).
- The updater of every past release is run against the current code under test, since an update is carried out by the version already installed.
- The release check script and the end of the installer are covered by tests. CI checks out the release tags those tests need.

## 2.0.10

- `/ari-update` no longer tells anyone to run SQL by hand. ARI applies its schema itself: `lib/db/setup.sql` on every start, and an enabled module's `schema.sql` when it changes. The prompt also says never to run a module's `uninstall.sql`, which removes that module's tables.

## 2.0.9

Fixes to the release-based updater from 2.0.8.

- At "Merge these updates?", only `y`, `yes`, or Enter on a default-yes prompt is a yes. Typing `no` used to go ahead with the update.
- A named release older than the installed one is always refused, before anything is downloaded.
- When the installed version and git history disagree, or the installed version cannot be read, the update needs a typed `yes`.
- `./ari update` runs git with your own configuration and shows git's errors, so private mirrors can authenticate.
- The update stops up front on a shallow clone, on a copy that shares no history with the release, and on conflicts left by an earlier git operation.
- Only the missing release is downloaded. `--edge` fetches only `main`.
- The startup notice asks the same `upstream` remote that `./ari update` uses.
- Installer: an unknown `ARI_VERSION` stops the install before anything is cloned, and a named release always goes into a folder of its own.
- `/ari-update` asks which release to move to when more than one is newer.

## 2.0.8

- `./ari update` moves to the latest release instead of the tip of `main`.
- `./ari update <version>` moves to a specific newer release. Downgrades are refused.
- `./ari update --edge` keeps the earlier behaviour of following `main`.
- `./ari start` says which release is available: "ARI 2.0.9 available (you have 2.0.8)".
- New installs land on the latest release. `ARI_VERSION=<version>` or `ARI_VERSION=edge` chooses otherwise.
