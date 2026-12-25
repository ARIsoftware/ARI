#!/usr/bin/env node

/**
 * ARI Installer — Main Interactive Installer
 *
 * Zero-dependency Node.js script that installs remaining tools (Git, GitHub
 * CLI, pnpm, Vercel CLI, Supabase CLI, PostgreSQL, pgweb, cloudflared, Claude
 * Code), clones the ARI repo, runs pnpm install, and verifies the full setup.
 *
 * Called by install.sh after Homebrew + Node.js are bootstrapped.
 */

import { execSync, exec as execCb, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import os from 'os';
import crypto from 'crypto';
import https from 'https';
import { createRequire } from 'module';
import { pipeline } from 'stream';

const cjsRequire = createRequire(import.meta.url);
const ARI_BRANCH = process.env.ARI_BRANCH || 'main';
// Branch names only — this value reaches a URL and a `git clone` shell string.
// Dot segments would traverse raw.githubusercontent onto another repository;
// shell metacharacters or a leading dash would inject into git's argv.
if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ARI_BRANCH) || ARI_BRANCH.includes('..')) {
  console.error(`Invalid ARI_BRANCH: '${ARI_BRANCH}'`);
  process.exit(1);
}

// Which ARI to install from main: the newest release tag (default), a specific
// release, or "edge" for the unreleased tip of main. Ignored when ARI_BRANCH
// names another branch. Release tags are bare X.Y.Z — see pinToRelease().
const RELEASE_TAG_RE = /^\d+\.\d+\.\d+$/;
const ARI_REPO_URL = 'https://github.com/ARIsoftware/ARI.git';
const ARI_VERSION = (process.env.ARI_VERSION || 'latest').replace(/^v(?=\d)/, '');
if (ARI_VERSION !== 'latest' && ARI_VERSION !== 'edge' && !RELEASE_TAG_RE.test(ARI_VERSION)) {
  console.error(`Invalid ARI_VERSION: '${ARI_VERSION}' (expected latest, edge, or a release like 2.0.5)`);
  process.exit(1);
}

// Local-dev Postgres password used on Windows. EDB's installer leaves the
// postgres superuser with no usable password unless we pass one via --override
// at install time. Resolution order:
//   1. $ARI_POSTGRES_PASSWORD              (explicit override for CI/scripting)
//   2. password parsed from ~/ARI/.env.local DATABASE_URL  (re-run case)
//   3. fresh crypto.randomBytes            (first run)
//
// On re-run we MUST reuse the existing password — the EDB-installed Postgres
// service still has the old one, and a new winget --override will silently
// no-op because winget already considers the package "installed". Probing
// the default install dir's .env.local lets us recover that value without
// requiring the user to set an env var manually.
const DEFAULT_INSTALL_DIR = path.join(os.homedir(), 'ARI');
// The password is interpolated into a shell command on Windows (winget
// --override) and echoed into recovery instructions, so the two INHERITED
// sources (env var, value parsed back out of an existing .env.local) must be
// constrained to shell-inert characters — a value like `x" & evil & "` would
// otherwise break out of the quoted --override string. Freshly generated
// passwords already match this alphabet. Anything else → generate fresh.
const SAFE_PG_PASSWORD_RE = /^[A-Za-z0-9_-]{8,64}$/;
// True when POSTGRES_PASSWORD was made up by this run rather than inherited.
let POSTGRES_PASSWORD_GENERATED = false;
const POSTGRES_PASSWORD = (() => {
  const inherited = (() => {
    if (process.env.ARI_POSTGRES_PASSWORD) return process.env.ARI_POSTGRES_PASSWORD;
    const envPath = path.join(DEFAULT_INSTALL_DIR, '.env.local');
    if (fs.existsSync(envPath)) {
      try {
        const m = fs.readFileSync(envPath, 'utf8')
          .match(/^DATABASE_URL=postgresql:\/\/postgres:([^@]+)@/m);
        if (m) return decodeURIComponent(m[1]);
      } catch { /* fall through to fresh */ }
    }
    return null;
  })();
  if (inherited) {
    if (SAFE_PG_PASSWORD_RE.test(inherited)) return inherited;
    console.warn('  Ignoring inherited Postgres password (unsupported characters); generating a fresh one.');
  }
  POSTGRES_PASSWORD_GENERATED = true;
  return crypto.randomBytes(12).toString('base64').replace(/[+/=]/g, '');
})();

// ── ANSI Colors & Symbols ───────────────────────────────────────────────────

const BLUE = '\x1b[1;34m';
const DIM_BLUE = '\x1b[34m';
const GREEN = '\x1b[1;32m';
const YELLOW = '\x1b[1;33m';
const RED = '\x1b[1;31m';
const CYAN = '\x1b[1;36m';
const DIM = '\x1b[2m';
const BOLD = '\x1b[1m';
const RESET = '\x1b[0m';
const HIDE_CURSOR = '\x1b[?25l';
const SHOW_CURSOR = '\x1b[?25h';

const SYM_CHECK = `${GREEN}✔${RESET}`;
const SYM_CROSS = `${RED}✘${RESET}`;
const SYM_ARROW = `${DIM}○${RESET}`;
const SYM_DASH = `${DIM}–${RESET}`;
const SYM_WARN = `${YELLOW}⚠${RESET}`;

// ── Utility Functions ───────────────────────────────────────────────────────

function blue(s) { return `${BLUE}${s}${RESET}`; }
function dim(s) { return `${DIM}${s}${RESET}`; }
function green(s) { return `${GREEN}${s}${RESET}`; }
function red(s) { return `${RED}${s}${RESET}`; }
function yellow(s) { return `${YELLOW}${s}${RESET}`; }
function bold(s) { return `${BOLD}${s}${RESET}`; }

function run(cmd, opts = {}) {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: 'pipe', ...opts }).trim();
  } catch {
    return null;
  }
}

function runAsync(cmd, opts = {}) {
  return new Promise((resolve, reject) => {
    execCb(cmd, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, ...opts }, (error, stdout, stderr) => {
      if (error) {
        // Some installers (winget, EDB) exit non-zero with empty stderr but
        // useful info in stdout — and the exit code itself is often the real
        // signal. Surface all three so failures are debuggable.
        const parts = [];
        if (typeof error.code !== 'undefined') parts.push(`Exit code: ${error.code}`);
        const trimmedStderr = (stderr || '').trim();
        const trimmedStdout = (stdout || '').trim();
        if (trimmedStderr) parts.push(`stderr: ${trimmedStderr}`);
        if (trimmedStdout) parts.push(`stdout: ${trimmedStdout}`);
        if (parts.length === 0) parts.push(error.message);
        reject(new Error(parts.join('\n')));
      } else {
        resolve(stdout.trim());
      }
    });
  });
}

// ── Windows PATH helpers ────────────────────────────────────────────────────
// Node captures process.env.PATH at startup. After `winget install <tool>`,
// the new binary is on the system PATH but NOT in this process's PATH. These
// helpers re-read PATH from the registry / known install dirs so subsequent
// detect() calls actually see the just-installed tools.

function refreshWindowsPath() {
  if (process.platform !== 'win32') return;
  try {
    const cmd =
      'powershell -NoProfile -Command "' +
      "[System.Environment]::GetEnvironmentVariable('Path','Machine') + ';' + " +
      "[System.Environment]::GetEnvironmentVariable('Path','User')\"";
    const merged = execSync(cmd, { encoding: 'utf8', stdio: 'pipe' }).trim();
    if (merged) process.env.PATH = merged;
  } catch { /* best-effort */ }
}

const WIN_POSTGRES_BASE = 'C:\\Program Files\\PostgreSQL';

// Versions are stable for the duration of an install run — winget can't add a
// new EDB Postgres mid-process. Cache the readdir result.
let _winPostgresVersionsCache = null;
function findWindowsPostgresVersions() {
  if (process.platform !== 'win32') return [];
  if (_winPostgresVersionsCache) return _winPostgresVersionsCache;
  if (!fs.existsSync(WIN_POSTGRES_BASE)) return [];
  try {
    _winPostgresVersionsCache = fs.readdirSync(WIN_POSTGRES_BASE)
      .filter(d => /^\d+$/.test(d))
      .sort((a, b) => Number(b) - Number(a));
    return _winPostgresVersionsCache;
  } catch {
    return [];
  }
}

// EDB names its Windows service postgresql-x64-<version> and starts it with
// `pg_ctl.exe runservice -N "<name>" -D "<data dir>"`. Takes the JSON that
// `Get-CimInstance Win32_Service | Select-Object Name,State,PathName |
// ConvertTo-Json` prints (an object for one service, an array for several).
function parseWindowsPostgresServices(json) {
  let parsed;
  try {
    parsed = JSON.parse(json);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : [parsed];
  const services = [];
  for (const s of list) {
    const match = /^postgresql-x64-(\d+(?:\.\d+)?)$/.exec(s?.Name ?? '');
    if (!match) continue;
    const dir = /\s-D\s+(?:"([^"]+)"|(\S+))/.exec(s.PathName ?? '');
    services.push({
      service: s.Name,
      version: match[1],
      dataDir: dir ? dir[1] ?? dir[2] : null,
      running: s.State === 'Running',
    });
  }
  return services;
}

// The Postgres install the recovery steps should name: a running service first
// (it holds port 5432, so it's the one that rejected our password), then any
// service, then the newest version folder on disk, then 17 — the version this
// installer installs. Newest wins within each group.
function pickWindowsPostgres(services, versions) {
  const newest = (list) => [...list].sort((a, b) => parseFloat(b.version) - parseFloat(a.version))[0];
  const found = newest(services.filter(s => s.running)) ?? newest(services);
  const version = found?.version ?? versions[0] ?? '17';
  return {
    version,
    service: found?.service ?? `postgresql-x64-${version}`,
    dataDir: found?.dataDir ?? `${WIN_POSTGRES_BASE}\\${version}\\data`,
  };
}

function detectWindowsPostgres() {
  const json = run(
    'powershell -NoProfile -Command "Get-CimInstance Win32_Service | ' +
    "Where-Object Name -like 'postgresql-x64-*' | " +
    'Select-Object Name,State,PathName | ConvertTo-Json -Compress"',
  );
  return pickWindowsPostgres(json ? parseWindowsPostgresServices(json) : [], findWindowsPostgresVersions());
}

function ensureWindowsPostgresPath() {
  if (process.platform !== 'win32') return;
  for (const v of findWindowsPostgresVersions()) {
    const bin = path.join(WIN_POSTGRES_BASE, v, 'bin');
    const entries = (process.env.PATH || '').split(';');
    if (fs.existsSync(bin) && !entries.includes(bin)) {
      process.env.PATH = bin + ';' + (process.env.PATH || '');
    }
  }
}

// Where Windows-only binaries we download (pgweb, supabase) live. Independent
// of the ARI clone location since installTools() runs before cloneAndSetup().
function getWindowsAriBinDir() {
  return path.join(process.env.LOCALAPPDATA || os.homedir(), 'ARI', 'bin');
}

// We download supabase.exe and pgweb.exe into getWindowsAriBinDir() but never
// mutate the user's PATH. detect*() helpers paper over this with absolute-path
// fallbacks, but downstream `run()`/`spawn()` calls (e.g. `supabase status`,
// `supabase start`, `pgweb --version`) don't — they fail to resolve the bare
// name. Prepend the bin dir to this process's PATH so those calls find the
// just-installed binaries.
function ensureWindowsAriBinPath() {
  if (process.platform !== 'win32') return;
  const binDir = getWindowsAriBinDir();
  if (!fs.existsSync(binDir)) return;
  const entries = (process.env.PATH || '').split(';');
  if (!entries.includes(binDir)) {
    process.env.PATH = binDir + ';' + (process.env.PATH || '');
  }
}

// Map Node's process.arch to the convention used in GitHub release asset names.
function getWindowsReleaseArch() {
  return process.arch === 'arm64' ? 'arm64' : 'amd64';
}

// Same for cloudflared's Linux static binaries (cloudflared-linux-<arch>).
// Returns null for architectures that have no published asset.
function getLinuxReleaseArch() {
  return { x64: 'amd64', arm64: 'arm64', arm: 'arm', ia32: '386' }[process.arch] || null;
}

// Find a release asset by arch, falling back to amd64 if no arch-specific one
// is published. amd64 binaries run on Windows ARM64 via emulation.
function findWindowsArchAsset(release, namePattern) {
  const arch = getWindowsReleaseArch();
  const archPattern = new RegExp(namePattern.replace('{arch}', arch), 'i');
  const direct = release.assets && release.assets.find(a => archPattern.test(a.name));
  if (direct) return direct;
  if (arch !== 'amd64') {
    const amdPattern = new RegExp(namePattern.replace('{arch}', 'amd64'), 'i');
    return release.assets && release.assets.find(a => amdPattern.test(a.name));
  }
  return null;
}

// Downloads are limited to GitHub-owned hosts: release JSON and binaries only
// ever come from api.github.com / github.com / *.githubusercontent.com, so a
// redirect must never be able to point the installer anywhere else.
const ALLOWED_DOWNLOAD_HOSTS = /^(api\.github\.com|github\.com|codeload\.github\.com|([a-z0-9-]+\.)*githubusercontent\.com)$/i;

function assertAllowedDownloadUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !ALLOWED_DOWNLOAD_HOSTS.test(parsed.hostname)) {
    throw new Error(`Refusing to download from unexpected host: ${parsed.hostname}`);
  }
}

function httpGetJson(url, headers = {}, redirectsLeft = 3) {
  assertAllowedDownloadUrl(url);
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'ari-installer', ...headers } }, (res) => {
      // Follow redirects (bounded, same host allowlist re-applied)
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(new Error(`Too many redirects for ${url}`));
        try { return resolve(httpGetJson(res.headers.location, headers, redirectsLeft - 1)); }
        catch (e) { return reject(e); }
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`GET ${url} returned ${res.statusCode}`));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error(`Invalid JSON from ${url}: ${e.message}`)); }
      });
    }).on('error', reject);
  });
}

function httpDownload(url, destPath, redirectsLeft = 3) {
  assertAllowedDownloadUrl(url);
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'ari-installer' }, timeout: 30_000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return reject(new Error(`Too many redirects for ${url}`));
        try { return resolve(httpDownload(res.headers.location, destPath, redirectsLeft - 1)); }
        catch (e) { return reject(e); }
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`GET ${url} returned ${res.statusCode}`));
      }
      // pipeline, not pipe: a connection cut off halfway must fail here, not
      // leave the installer waiting forever.
      pipeline(res, fs.createWriteStream(destPath), (err) => {
        if (!err) return resolve();
        try { fs.unlinkSync(destPath); } catch { /* never created */ }
        reject(err);
      });
    }).on('timeout', function () { this.destroy(new Error(`No answer from ${url}`)); }).on('error', reject);
  });
}

/**
 * Verify a downloaded release asset against the release's checksums file when
 * one is published (supabase/cli and pgweb both ship one). Hard-fails on a
 * mismatch; quietly continues when the release has no checksums asset.
 */
async function verifyReleaseChecksum(release, assetName, filePath) {
  const checksumAsset = (release.assets || []).find((a) => /checksums?(\.[a-z0-9]+)?\.txt$/i.test(a.name || ''));
  if (!checksumAsset || !checksumAsset.browser_download_url) return;
  let listing;
  try {
    const tmp = filePath + '.checksums';
    await httpDownload(checksumAsset.browser_download_url, tmp);
    listing = fs.readFileSync(tmp, 'utf8');
    fs.unlinkSync(tmp);
  } catch {
    return; // can't fetch the listing — no verification possible, keep legacy behavior
  }
  const line = listing.split('\n').find((l) => l.trim().endsWith(assetName));
  const expected = line ? line.trim().split(/\s+/)[0].toLowerCase() : null;
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) return;
  const actual = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  if (actual !== expected) {
    try { fs.unlinkSync(filePath); } catch {}
    throw new Error(`Checksum mismatch for ${assetName} — download discarded.`);
  }
}

async function installPgwebWindows() {
  const binDir = getWindowsAriBinDir();
  fs.mkdirSync(binDir, { recursive: true });

  const release = await httpGetJson('https://api.github.com/repos/sosedoff/pgweb/releases/latest');
  const asset = findWindowsArchAsset(release, '^pgweb_windows_{arch}\\.zip$');
  if (!asset) throw new Error('pgweb release has no Windows zip asset for this architecture');

  const zipPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ari-pgweb-')), asset.name);
  await httpDownload(asset.browser_download_url, zipPath);
  await verifyReleaseChecksum(release, asset.name, zipPath);

  // Expand-Archive ships with PowerShell 5.1+ (Win10+).
  execSync(
    `powershell -NoProfile -Command "Expand-Archive -Force -Path '${zipPath}' -DestinationPath '${binDir}'"`,
    { stdio: 'pipe' }
  );

  // The pgweb zip contains a single file named like 'pgweb_windows_amd64'
  // (no .exe extension). Some GoReleaser builds nest under a folder of the
  // same name. Find anything pgweb-shaped and rename to pgweb.exe so cli.js
  // can spawn it without guessing.
  const flat = path.join(binDir, 'pgweb.exe');
  if (!fs.existsSync(flat)) {
    const found = findFileMatching(binDir, /^pgweb[\w.-]*$/i);
    if (found) {
      fs.renameSync(found, flat);
      const parent = path.dirname(found);
      if (parent !== binDir) {
        try { fs.rmdirSync(parent); } catch {}
      }
    }
  }

  try { fs.unlinkSync(zipPath); } catch {}

  if (!fs.existsSync(flat)) {
    throw new Error(`pgweb binary not found after extraction in ${binDir}`);
  }
  return flat;
}

// Walk a directory tree (one level deep is enough for our archives) and
// return the first file whose name matches `pattern`. Used by the Windows
// release extractors to locate binaries that may or may not be nested and
// may or may not have a .exe extension.
function findFileMatching(dir, pattern) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && pattern.test(entry.name)) return full;
    if (entry.isDirectory()) {
      try {
        for (const nested of fs.readdirSync(full, { withFileTypes: true })) {
          if (nested.isFile() && pattern.test(nested.name)) {
            return path.join(full, nested.name);
          }
        }
      } catch { /* unreadable subdir, skip */ }
    }
  }
  return null;
}

async function installSupabaseCliWindows() {
  const binDir = getWindowsAriBinDir();
  fs.mkdirSync(binDir, { recursive: true });

  const release = await httpGetJson('https://api.github.com/repos/supabase/cli/releases/latest');
  // Asset name pattern: supabase_<version>_windows_<arch>.tar.gz
  // (Supabase publishes only tar.gz for Windows, not zip.)
  const asset = findWindowsArchAsset(release, '^supabase_.*windows_{arch}\\.tar\\.gz$');
  if (!asset) throw new Error('supabase/cli release has no Windows tar.gz asset for this architecture');

  const tarPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ari-supabase-')), asset.name);
  await httpDownload(asset.browser_download_url, tarPath);
  await verifyReleaseChecksum(release, asset.name, tarPath);

  // Windows 10 1803+ ships bsdtar as tar.exe in System32; -xzf handles tar.gz.
  execSync(`tar -xzf "${tarPath}" -C "${binDir}"`, { stdio: 'pipe' });

  const flat = path.join(binDir, 'supabase.exe');
  if (!fs.existsSync(flat)) {
    const found = findFileMatching(binDir, /^supabase[\w.-]*$/i);
    if (found) {
      fs.renameSync(found, flat);
      const parent = path.dirname(found);
      if (parent !== binDir) {
        try { fs.rmdirSync(parent); } catch {}
      }
    }
  }

  try { fs.unlinkSync(tarPath); } catch {}

  if (!fs.existsSync(flat)) {
    throw new Error(`supabase binary not found after extraction in ${binDir}`);
  }
  return flat;
}

// The line for this computer's archive in a Supabase CLI checksums.txt:
// { name, sha256 }, or null.
function supabaseLinuxAsset(checksums, arch = getLinuxReleaseArch()) {
  for (const line of checksums.split('\n')) {
    const [sha256, name = ''] = line.trim().split(/\s+/);
    if (/^[0-9a-f]{64}$/.test(sha256) && new RegExp(`^supabase_[\\d.]+_linux_${arch}\\.tar\\.gz$`).test(name)) return { name, sha256 };
  }
  return null;
}

// Supabase's own release, checked against its published checksum before sudo
// puts it in /usr/local/bin, which is on every PATH that `./ari start` gets.
async function installSupabaseCliLinux() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ari-supabase-'));
  const base = 'https://github.com/supabase/cli/releases/latest/download';
  try {
    const list = path.join(dir, 'checksums.txt');
    await httpDownload(`${base}/checksums.txt`, list);
    const asset = supabaseLinuxAsset(fs.readFileSync(list, 'utf8'));
    if (!asset) throw new Error(`Supabase publishes no CLI for this computer (${process.arch}).`);
    const archive = path.join(dir, asset.name);
    await httpDownload(`${base}/${asset.name}`, archive);
    const actual = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
    if (actual !== asset.sha256) throw new Error(`Checksum mismatch for ${asset.name}: not installed.`);
    execSync(`tar -xzf "${archive}" -C "${dir}" supabase`, { stdio: 'pipe' });
    const sudo = process.getuid?.() === 0 ? [] : ['sudo'];
    const [cmd, ...args] = [...sudo, 'install', '-m', '755', path.join(dir, 'supabase'), '/usr/local/bin/supabase'];
    if (spawnSync(cmd, args, { stdio: 'inherit' }).status !== 0) throw new Error('Could not write /usr/local/bin/supabase.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function findWindowsPsqlExe() {
  for (const v of findWindowsPostgresVersions()) {
    const exe = path.join(WIN_POSTGRES_BASE, v, 'bin', 'psql.exe');
    if (fs.existsSync(exe)) return exe;
  }
  return null;
}

function askQuestion(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

// Enter takes the default; only a clear "y" or "yes" is a yes. Anything else —
// "yikes", a pasted path — is a no, so an unclear answer is never consent.
// SYNC: same rule as parseYesNo() in scripts/lib/update-target.js, which this
// standalone file cannot import.
function isYes(answer, defaultYes) {
  const value = String(answer).trim().toLowerCase();
  if (value === '') return defaultYes;
  return value === 'y' || value === 'yes';
}

// Like askQuestion, without echoing what is typed. Not trimmed: spaces can
// be part of a password.
function askSecret(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    const write = rl._writeToOutput.bind(rl);
    rl._writeToOutput = (text) => { if (!muted) write(text); };
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
    muted = true;
  });
}

async function askYesNo(question, defaultYes = true) {
  const hint = defaultYes ? '[Y/n]' : '[y/N]';
  const answer = await askQuestion(`  ${question} ${dim(hint)} `);
  return isYes(answer, defaultYes);
}

async function pressEnter(msg = 'Press ENTER to continue') {
  await askQuestion(`  ${dim(msg)} `);
}

// ── Spinner ─────────────────────────────────────────────────────────────────

class Spinner {
  constructor() {
    this.frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    this.i = 0;
    this.timer = null;
    this.text = '';
  }

  start(text = '') {
    this.text = text;
    this.startedAt = Date.now();
    process.stdout.write(HIDE_CURSOR);
    this.timer = setInterval(() => {
      const elapsedSec = Math.floor((Date.now() - this.startedAt) / 1000);
      const elapsedTag = elapsedSec >= 5 ? ` ${DIM}(${elapsedSec}s)${RESET}` : '';
      const frame = `${BLUE}${this.frames[this.i]}${RESET}`;
      process.stdout.write(`\r  ${frame} ${this.text}${elapsedTag}   `);
      this.i = (this.i + 1) % this.frames.length;
    }, 80);
  }

  update(text) {
    this.text = text;
  }

  success(text) {
    this.stop();
    console.log(`  ${SYM_CHECK} ${text}`);
  }

  error(text) {
    this.stop();
    console.log(`  ${SYM_CROSS} ${text}`);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      process.stdout.write('\r\x1b[2K');
      process.stdout.write(SHOW_CURSOR);
    }
  }
}

// ── Terminal UI Helpers ─────────────────────────────────────────────────────

function hr() {
  console.log(`  ${DIM_BLUE}${'─'.repeat(50)}${RESET}`);
}

function drawBox(lines) {
  const maxLen = Math.max(...lines.map((l) => stripAnsi(l).length));
  const w = maxLen + 4;
  const top = `  ${BLUE}╔${'═'.repeat(w)}╗${RESET}`;
  const bot = `  ${BLUE}╚${'═'.repeat(w)}╝${RESET}`;
  console.log(top);
  for (const line of lines) {
    const visible = stripAnsi(line).length;
    const pad = w - visible - 2;
    const left = Math.floor(pad / 2);
    const right = pad - left;
    console.log(`  ${BLUE}║${RESET} ${' '.repeat(left)}${line}${' '.repeat(right)} ${BLUE}║${RESET}`);
  }
  console.log(bot);
}

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

function showWelcome() {
  console.log('');
  console.log(`  ${CYAN}╔═══╗   ╔════╗   ═╗${RESET}`);
  console.log(`  ${CYAN}║   ║   ║    ║    ║${RESET}`);
  console.log(`  ${CYAN}╠═══╣   ╠════╝    ║${RESET}`);
  console.log(`  ${CYAN}║   ║   ║  ╚═╗    ║${RESET}`);
  console.log(`  ${CYAN}╩   ╩   ╩    ╩   ═╩═${RESET}`);
  console.log('');
  console.log(`  ${DIM}P R E M I E R   P E R S O N A L   P R O D U C T I V I T Y${RESET}`);
  console.log('');
  console.log(`  Platform: ${bold(platformLabel())}`);
  console.log('');
  console.log(`  Welcome to ARI. Engineered for those who want complete command over the`);
  console.log(`  software that runs their life. The first AI-enabled No Code workspace that`);
  console.log(`  can be completely customized to your workflow and grows with you. Build`);
  console.log(`  entirely new modules in minutes. Where mastery, modularity, and AI work in`);
  console.log(`  your favour so you can do your best work and live your best life.`);
  console.log('');

  console.log(`  This installer will set up everything you need to run ARI. The installer is`);
  console.log(`  open source as can be viewed on our Github repo.`);
  console.log(`  Need help? https://ari.software/docs`);
  console.log('');
  if (PLATFORM === 'darwin') {
    console.log(`    ${SYM_ARROW}  ${bold('Homebrew')}  ${dim('— macOS package manager')}`);
    console.log('');
  }
  console.log(`    ${SYM_ARROW}  ${bold('Node.js')}  ${dim('— JavaScript runtime')}`);
  console.log('');
  console.log(`    ${SYM_ARROW}  ${bold('Git')}  ${dim('— version control')}`);
  console.log('');
  console.log(`    ${SYM_ARROW}  ${bold('GitHub CLI')}  ${dim('— repository management')}`);
  console.log('');
  console.log(`    ${SYM_ARROW}  ${bold('pnpm')}  ${dim('— package manager')}`);
  console.log('');
  console.log(`    ${SYM_ARROW}  ${bold('Vercel CLI')}  ${dim('— deployment (optional)')}`);
  console.log('');
  console.log(`    ${SYM_ARROW}  ${bold('Supabase CLI')}  ${dim('— database tools')}`);
  console.log('');
  console.log(`    ${SYM_ARROW}  ${bold('PostgreSQL Server')}  ${dim('— database engine')}`);
  console.log('');
  console.log(`    ${SYM_ARROW}  ${bold('PostgreSQL Client')}  ${dim('— database operations (optional)')}`);
  console.log('');
  console.log(`    ${SYM_ARROW}  ${bold('pgweb')}  ${dim('— database UI (localhost:5050)')}`);
  console.log('');
  console.log(`    ${SYM_ARROW}  ${bold('Cloudflare Tunnel')}  ${dim('— share ARI over the internet (optional)')}`);
  console.log('');
  console.log(`    ${SYM_ARROW}  ${bold('Claude Code')}  ${dim('— AI coding assistant (optional)')}`);
  console.log('');
  console.log(`    ${SYM_ARROW}  ${bold('ARI')}  ${dim('— clone repo & install dependencies')}`);
  console.log('');
}

function showStepHeader(current, total, title) {
  console.log('');
  hr();
  console.log(`  ${blue(`Step ${current} of ${total}:`)} ${bold(title)}`);
  hr();
}

// ── Platform Detection ──────────────────────────────────────────────────────

const PLATFORM = process.env.ARI_PLATFORM || os.platform();   // darwin | linux | win32
// Allowlisted: PKG_MGR is interpolated into shell commands (`command -v ${PKG_MGR}`)
// and used as an object key — an arbitrary env value must not reach either.
const ALLOWED_PKG_MGRS = ['brew', 'apt', 'dnf', 'pacman', 'zypper', 'npm', 'winget', 'unknown'];
const PKG_MGR = (() => {
  const requested = process.env.ARI_PKG_MGR;
  if (requested && ALLOWED_PKG_MGRS.includes(requested)) return requested;
  if (requested) console.warn(`  Ignoring unsupported ARI_PKG_MGR: '${requested}'`);
  return PLATFORM === 'darwin' ? 'brew' : 'npm';
})();

function platformLabel() {
  if (PLATFORM === 'darwin') return 'macOS';
  if (PLATFORM === 'linux')  return `Linux (${PKG_MGR})`;
  if (PLATFORM === 'win32')  return 'Windows';
  return PLATFORM;
}

// What getInstallCmd decides on. The npm prefix is looked up only when a
// command needs it, and at the step that runs it: an earlier step can install npm.
function installEnv() {
  return { platform: PLATFORM, pkgMgr: PKG_MGR, npmPrefix: () => run('npm config get prefix') };
}

// A command is a string, or a function of installEnv() for one that depends on
// the machine (npmGlobalInstall). `linux` is a string for every Linux, or one
// command per package manager.
function getInstallCmd(cmds, env = installEnv()) {
  const cmd = pickInstallCmd(cmds, env);
  return (typeof cmd === 'function' ? cmd(env) : cmd) || null;
}

function pickInstallCmd(cmds, env) {
  if (typeof cmds !== 'object') return cmds;                   // universal command
  if (env.platform === 'win32' && cmds.win32) return cmds.win32;
  if (env.platform === 'darwin' && cmds.darwin) return cmds.darwin;
  if (env.platform === 'linux' && cmds.linux) {
    if (typeof cmds.linux !== 'object') return cmds.linux;
    if (cmds.linux[env.pkgMgr]) return cmds.linux[env.pkgMgr];
    if (cmds.linux.npm) return cmds.linux.npm;                 // npm fallback
  }
  if (cmds.fallback) return cmds.fallback;
  // A Homebrew command is a valid last resort on Linux only when Homebrew
  // (Linuxbrew) is actually present. This used to fall through to
  // `cmds.darwin` unconditionally, which on brew-less Linux/Windows hosts can
  // only fail with a confusing "try running this manually: brew ..." hint.
  // Null makes installTools print "No install method" and skip.
  if (cmds.darwin && env.platform === 'linux' && run('brew --version')) return cmds.darwin;
  return null;
}

// ── Global npm installs ─────────────────────────────────────────────────────
// `npm install -g` fails on Linux with the Node.js a distro provides, for two
// reasons. npm is a package of its own next to nodejs on Arch (Omarchy),
// Debian/Ubuntu and openSUSE, so it can be missing while node works. And npm's
// global prefix is /usr there (and with NodeSource), which only root can
// write. A Node.js from nvm, mise or fnm, or a `prefix` in ~/.npmrc, is the
// user's own and gets no sudo; neither does root.

// Installs the distro's npm, whose global prefix is /usr.
const LINUX_NPM_PACKAGE = {
  apt: 'sudo apt-get install -y npm',
  dnf: 'sudo dnf install -y npm',
  pacman: 'sudo pacman -S --noconfirm npm',
  zypper: 'sudo zypper install -y npm',
};

function npmGlobalInstall(pkg) {
  return (env) => {
    if (env.platform !== 'linux') return `npm install -g ${pkg}`;
    const prefix = env.npmPrefix();
    if (!prefix) {
      const installNpm = LINUX_NPM_PACKAGE[env.pkgMgr];
      return installNpm ? `${installNpm} && sudo npm install -g ${pkg}` : null;
    }
    return `${canWriteNpmPrefix(prefix) ? '' : 'sudo '}npm install -g ${pkg}`;
  };
}

// pacman downloads the files its package list names, as of the last sync. Once
// a package is updated, mirrors drop the old file, so an install from an older
// list fails (404) until the system is upgraded. Omarchy's pacman hook refuses
// a direct `pacman -Syu` (its upgrades go through `omarchy update`), and
// `pacman -Sy <pkg>` is a partial upgrade, which Arch does not support.
function pacmanUpgradeCmd(cmd, { omarchy }) {
  if (!/\bpacman -S /.test(cmd)) return null;
  return omarchy() ? 'omarchy update' : 'sudo pacman -Syu';
}

// npm -g puts packages in <prefix>/lib/node_modules and links their commands
// into <prefix>/bin, creating either when missing.
function canWriteNpmPrefix(prefix) {
  return [path.join(prefix, 'lib', 'node_modules'), path.join(prefix, 'bin')].every((dir) => {
    let existing = dir;
    while (!fs.existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) return false;
      existing = parent;
    }
    try {
      fs.accessSync(existing, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  });
}

// ── Detection Functions ─────────────────────────────────────────────────────

function parseVersion(str) {
  if (!str) return null;
  const match = str.match(/(\d+\.\d+\.\d+)/);
  return match ? match[1] : null;
}

function isVersionBelow(current, minimum) {
  if (!current || !minimum) return true;
  const cur = current.split('.').map(Number);
  const min = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((cur[i] || 0) < (min[i] || 0)) return true;
    if ((cur[i] || 0) > (min[i] || 0)) return false;
  }
  return false;
}

function detectBrew() {
  const out = run('brew --version');
  return { installed: !!out, version: out ? parseVersion(out) : null };
}

// The oldest Node.js that satisfies package.json's packageManager (pnpm 11:
// 22.13), Next.js (20.9) and every dependency's `engines` (22.19).
// SYNC: scripts/install.sh, scripts/install.ps1 and ./ari doctor.
const MIN_NODE_VERSION = '22.19.0';

function detectNode() {
  const out = run('node --version');
  const ver = out ? parseVersion(out) : null;
  return { installed: !!ver, version: ver, sufficient: !!ver && !isVersionBelow(ver, MIN_NODE_VERSION) };
}

function oldNodeMessage(version) {
  return [
    `ARI needs Node.js ${MIN_NODE_VERSION} or newer. This computer has ${version}.`,
    'Install the current LTS from https://nodejs.org, or with your version manager',
    '(for example: nvm install --lts), then open a new terminal and run the installer again.',
  ];
}

function detectGit() {
  const out = run('git --version');
  return { installed: !!out, version: out ? parseVersion(out) : null };
}

function detectPnpm() {
  const out = run('pnpm --version');
  return { installed: !!out, version: out ? parseVersion(out) : null };
}

function detectVercelCli() {
  const out = run('vercel --version');
  return { installed: !!out, version: out ? parseVersion(out) : null };
}

function detectSupabaseCli() {
  let out = run('supabase --version');
  if (!out && process.platform === 'win32') {
    const exe = path.join(getWindowsAriBinDir(), 'supabase.exe');
    if (fs.existsSync(exe)) out = run(`"${exe}" --version`);
  }
  return { installed: !!out, version: out ? parseVersion(out) : null };
}

// Claude Code's native installer (Linux) puts the command in ~/.local/bin,
// which is not on every PATH.
const CLAUDE_NATIVE_BIN = path.join(os.homedir(), '.local', 'bin', 'claude');

function detectClaudeCode() {
  let out = run('claude --version');
  if (!out && PLATFORM === 'linux' && fs.existsSync(CLAUDE_NATIVE_BIN)) {
    out = run(`"${CLAUDE_NATIVE_BIN}" --version`);
  }
  return { installed: !!out, version: out ? parseVersion(out) : null };
}

function detectPsql() {
  // Check standard PATH, then platform-specific known locations.
  let out = run('psql --version');
  if (!out) {
    if (process.platform === 'darwin') {
      out = run('/opt/homebrew/opt/libpq/bin/psql --version');
    } else if (process.platform === 'win32') {
      const exe = findWindowsPsqlExe();
      if (exe) out = run(`"${exe}" --version`);
    }
  }
  if (!out) return { installed: false, version: null };
  // psql outputs "psql (PostgreSQL) 18.3" — only two version parts, so parseVersion won't match
  const match = out.match(/(\d+\.\d+(?:\.\d+)?)/);
  return { installed: true, version: match ? match[1] : null };
}

function detectCloudflared() {
  let out = run('cloudflared --version');
  if (!out && process.platform === 'win32') {
    // winget's MSI/portable installs only update PATH for new shells; probe
    // the known install locations so verification is deterministic.
    const candidates = [
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'cloudflared', 'cloudflared.exe'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'cloudflared', 'cloudflared.exe'),
      path.join(process.env.LOCALAPPDATA || os.homedir(), 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
    ];
    for (const exe of candidates) {
      if (fs.existsSync(exe)) { out = run(`"${exe}" --version`); if (out) break; }
    }
  }
  if (!out) return { installed: false, version: null };
  // cloudflared versions are YYYY.M.N (e.g. 2026.9.1)
  const match = out.match(/(\d{4}\.\d+\.\d+)/);
  return { installed: true, version: match ? match[1] : null };
}

function detectPgweb() {
  let out = run('pgweb --version');
  if (!out && process.platform === 'win32') {
    const exe = path.join(getWindowsAriBinDir(), 'pgweb.exe');
    if (fs.existsSync(exe)) out = run(`"${exe}" --version`);
  }
  if (!out) return { installed: false, version: null };
  const match = out.match(/(\d+\.\d+(?:\.\d+)?)/);
  return { installed: true, version: match ? match[1] : null };
}

// Homebrew's PostgreSQL formulas on this Mac, 17 first (the version this
// installer installs), then newest first.
function parseMacPostgresFormulas(list) {
  const major = (name) => Number(name.split('@')[1] ?? 0);
  return String(list ?? '').split('\n').map((name) => name.trim())
    .filter((name) => /^postgresql(@\d+)?$/.test(name))
    .sort((a, b) => (major(b) === 17) - (major(a) === 17) || major(b) - major(a));
}

function macPostgresFormulas() {
  return parseMacPostgresFormulas(run('brew list --formula -1'));
}

// Something already listens on PostgreSQL's port: Postgres.app, EDB's
// installer or another Homebrew version. A second server can't share it.
function macPostgresPortInUse() {
  return run('nc -z -w 2 127.0.0.1 5432') !== null;
}

// The PostgreSQL server program itself. pg_isready and psql are no proof:
// both come with the client packages.
const LINUX_SERVER_DIRS = ['/usr/lib/postgresql', '/usr'];
function findLinuxPostgresServer(roots = LINUX_SERVER_DIRS) {
  if (run('command -v postgres') !== null) return true;
  const [versioned, usr] = roots;
  const list = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
  return [
    path.join(usr, 'bin', 'postgres'),
    // Debian and Ubuntu: /usr/lib/postgresql/16/bin
    ...list(versioned).map((v) => path.join(versioned, v, 'bin', 'postgres')),
    // openSUSE: /usr/lib/postgresql16/bin
    ...list(path.join(usr, 'lib')).filter((d) => /^postgresql\d+$/.test(d)).map((d) => path.join(usr, 'lib', d, 'bin', 'postgres')),
    // postgresql.org's packages on Fedora and RHEL: /usr/pgsql-16/bin
    ...list(usr).filter((d) => /^pgsql-\d+$/.test(d)).map((d) => path.join(usr, d, 'bin', 'postgres')),
  ].some((file) => fs.existsSync(file));
}

function detectPostgresServer() {
  let installed;
  if (PLATFORM === 'darwin') {
    installed = macPostgresFormulas().length > 0 || macPostgresPortInUse();
  } else if (PLATFORM === 'win32') {
    // EDB's installer puts it in C:\Program Files\PostgreSQL\<v>\bin, which
    // winget doesn't add to PATH.
    installed = findWindowsPsqlExe() !== null;
  } else {
    // A server that answers counts too, such as one in a container.
    installed = findLinuxPostgresServer() || run('pg_isready -q') !== null;
  }
  return installed
    ? { installed: true, version: detectPsql().version ?? 'unknown' }
    : { installed: false, version: null };
}

function detectGhCli() {
  const out = run('gh --version');
  return { installed: !!out, version: out ? parseVersion(out) : null };
}

function detectDocker() {
  const version = run('docker --version');
  if (!version) return { installed: false, running: false, version: null };
  const running = !!run('docker info');
  return { installed: true, running, version: parseVersion(version) };
}

async function waitForDocker(initialStatus) {
  if (!initialStatus.installed) {
    console.log(`  ${SYM_WARN} ${yellow('Docker is not installed.')}`);
    if (PLATFORM === 'win32') {
      console.log('');
      console.log(`  Local Supabase needs Docker Desktop, which isn't installed.`);
      console.log(`    1. Install Docker Desktop: ${blue('https://www.docker.com/products/docker-desktop')}`);
      console.log(`    2. Reboot if prompted.`);
      console.log(`    3. Launch Docker Desktop and wait for the whale icon to be steady.`);
      console.log(`    4. Re-run this installer and pick "Local Supabase" again.`);
    } else {
      console.log(`  ${dim('Install Docker Desktop: https://www.docker.com/products/docker-desktop')}`);
    }
    return false;
  }

  const maxRetries = 2;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    console.log(`  ${SYM_WARN} ${yellow('Docker is not running.')}`);
    console.log('');
    console.log(`  Please start Docker and wait until it is ready.`);

    await pressEnter('Then press ENTER to continue');
    console.log('');

    if (detectDocker().running) return true;
  }

  console.log(`  ${dim('Skipping local Supabase setup — Docker is required.')}`);
  return false;
}

// ── Tool Definitions ────────────────────────────────────────────────────────

const TOOLS = [
  ...(PLATFORM === 'darwin' ? [{
    id: 'homebrew',
    name: 'Homebrew',
    required: true,
    installCmds: {
      darwin: '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"',
    },
    detect: detectBrew,
    description: 'macOS package manager for installing developer tools.',
  }] : []),
  {
    id: 'node',
    name: 'Node.js',
    required: true,
    installCmds: {
      darwin: 'brew install node',
      linux: {
        apt: 'curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo bash - && sudo apt-get install -y nodejs',
        dnf: 'sudo dnf install -y nodejs',
        pacman: 'sudo pacman -S --noconfirm nodejs npm',
        zypper: 'sudo zypper install -y nodejs',
      },
      win32: 'winget install -e --id OpenJS.NodeJS.LTS --source winget --accept-source-agreements --accept-package-agreements',
    },
    detect: detectNode,
    description: 'JavaScript runtime that powers ARI.',
  },
  {
    id: 'git',
    name: 'Git',
    required: true,
    installCmds: {
      darwin: 'brew install git',
      linux: {
        apt: 'sudo apt-get install -y git',
        dnf: 'sudo dnf install -y git',
        pacman: 'sudo pacman -S --noconfirm git',
        zypper: 'sudo zypper install -y git',
      },
      win32: 'winget install -e --id Git.Git --source winget --accept-source-agreements --accept-package-agreements',
    },
    detect: detectGit,
    description: 'Version control system for managing source code.',
  },
  {
    id: 'gh',
    name: 'GitHub CLI',
    required: true,
    installCmds: {
      darwin: 'brew install gh',
      linux: {
        // gh is not in the default Debian/older-Ubuntu repos — add GitHub's
        // signed apt source first, then install. Idempotent: re-running
        // overwrites the keyring and sources.list.d entry safely.
        apt:
          'sudo mkdir -p -m 755 /etc/apt/keyrings && ' +
          'curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | ' +
          'sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null && ' +
          'sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg && ' +
          'echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | ' +
          'sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null && ' +
          'sudo apt-get update && sudo apt-get install -y gh',
        // Older RHEL/CentOS don't ship gh either; add GitHub's rpm repo first.
        dnf:
          "sudo dnf install -y 'dnf-command(config-manager)' && " +
          'sudo dnf config-manager --add-repo https://cli.github.com/packages/rpm/gh-cli.repo && ' +
          'sudo dnf install -y gh',
        pacman: 'sudo pacman -S --noconfirm github-cli',
      },
      win32: 'winget install -e --id GitHub.cli --source winget --accept-source-agreements --accept-package-agreements',
    },
    detect: detectGhCli,
    description: 'GitHub CLI for creating and managing your private repository.',
  },
  {
    id: 'pnpm',
    name: 'pnpm',
    required: true,
    installCmds: {
      darwin: 'brew install pnpm',
      // Arch ships pnpm itself, and can have node without npm (Omarchy does).
      linux: { pacman: 'sudo pacman -S --noconfirm pnpm' },
      fallback: npmGlobalInstall('pnpm'),
    },
    detect: detectPnpm,
    description: 'Fast, disk space efficient package manager used by ARI.',
  },
  {
    id: 'vercel',
    name: 'Vercel CLI',
    required: false,
    installCmds: npmGlobalInstall('vercel'),
    detect: detectVercelCli,
    description: 'Deploy and manage ARI on Vercel hosting.',
  },
  {
    id: 'supabase',
    // Supabase explicitly disabled `npm install -g supabase` (it exits non-zero
    // by design). brew works on macOS. On Windows we download the prebuilt
    // amd64 binary from their GitHub releases (handled as a special case in
    // installTools) since their winget id is unreliable. Required only on
    // macOS — Local Postgres mode (Windows default) doesn't need it.
    name: 'Supabase CLI',
    required: PLATFORM === 'darwin',
    installCmds: {
      darwin: 'brew install supabase/tap/supabase',
    },
    detect: detectSupabaseCli,
    description: 'Database management tools for Supabase PostgreSQL.',
  },
  {
    id: 'postgresql',
    name: 'PostgreSQL Server',
    required: true,
    installCmds: {
      darwin: 'brew install postgresql@17 && brew services start postgresql@17',
      linux: {
        apt: 'sudo apt-get install -y postgresql',
        dnf: 'sudo dnf install -y postgresql-server && sudo env PGSETUP_INITDB_OPTIONS="--auth-local=peer --auth-host=scram-sha-256" postgresql-setup --initdb && sudo systemctl enable postgresql && sudo systemctl start postgresql',
        pacman: 'sudo pacman -S --noconfirm postgresql && sudo -u postgres initdb -D /var/lib/postgres/data --auth-local=peer --auth-host=scram-sha-256 && sudo systemctl enable postgresql && sudo systemctl start postgresql',
        // openSUSE's service runs initdb itself, on its first start.
        zypper: 'sudo zypper install -y postgresql-server && ' +
          "sudo sed -i 's/^POSTGRES_INITDB_OPTS=.*/POSTGRES_INITDB_OPTS=\"--auth-local=peer --auth-host=scram-sha-256\"/' /etc/sysconfig/postgresql && " +
          'sudo systemctl enable postgresql && sudo systemctl start postgresql',
      },
      // winget-pkgs organizes Postgres by major version (PostgreSQL.PostgreSQL.17,
      // .18, etc.) — there is no bare PostgreSQL.PostgreSQL id. We pin to v17
      // to match the rest of the codebase (postgresql@17 on macOS,
      // postgresql-x64-17 service name on Windows, setup.sql expectations).
      //
      // --disable-components pgAdmin,stackbuilder explicitly skips the
      // ~600 MB pgAdmin Python/Flask GUI (ARI talks to Postgres via the pg
      // Node module — pgweb is the user-facing DB UI on both platforms)
      // and StackBuilder (extension picker GUI). EDB treats
      // --enable-components additively rather than restrictively, so
      // --disable-components is the unambiguous form. Cuts install time
      // from ~3 minutes to ~30 seconds.
      //
      // --force bypasses winget's "already installed" check, which fires
      // when EDB's uninstaller leaves an Add/Remove Programs registry entry
      // behind — common after partial cleanups. Without this, a re-install
      // attempt fails with 0x8A15002B (no upgrade available) even though
      // the binaries are gone.
      win32:
        `winget install -e --id PostgreSQL.PostgreSQL.17 --source winget --force ` +
        `--accept-source-agreements --accept-package-agreements ` +
        `--override "--mode unattended --unattendedmodeui none ` +
        `--superpassword ${POSTGRES_PASSWORD} ` +
        `--servicepassword ${POSTGRES_PASSWORD} ` +
        `--disable-components pgAdmin,stackbuilder"`,
    },
    detect: detectPostgresServer,
    description: 'Database server for ARI data storage.',
    // Windows: the install above set the postgres password (--superpassword).
    afterInstall: PLATFORM === 'win32' ? showNewPostgresPassword : null,
    // Stream installer output instead of using a spinner — winget download
    // progress + EDB unpacking progress are useful signal during a multi-
    // minute install.
    streamOutput: true,
  },
  // psql is a separate tool on macOS/Linux but bundled with PostgreSQL.PostgreSQL
  // on Windows (no separate winget package exists). On Windows we skip this
  // entry entirely — detectPsql() picks up the bundled binary.
  ...(PLATFORM === 'win32' ? [] : [{
    id: 'psql',
    name: 'PostgreSQL Client',
    required: false,
    installCmds: {
      darwin: 'brew install libpq',
      linux: {
        apt: 'sudo apt-get install -y postgresql-client',
        dnf: 'sudo dnf install -y postgresql',
        pacman: 'sudo pacman -S --noconfirm postgresql-libs',
        zypper: 'sudo zypper install -y postgresql',
      },
    },
    detect: detectPsql,
    description: 'PostgreSQL client for running database commands from the terminal.',
  }]),
  {
    id: 'pgweb',
    name: 'pgweb',
    required: true,
    installCmds: {
      darwin: 'brew install pgweb',
      linux: {
        apt: 'sudo apt-get install -y pgweb',
        dnf: 'sudo dnf install -y pgweb',
      },
      fallback: 'go install github.com/sosedoff/pgweb@latest',
    },
    detect: detectPgweb,
    description: 'Lightweight web UI for PostgreSQL (runs on localhost:5050).',
  },
  {
    id: 'cloudflared',
    name: 'Cloudflare Tunnel (cloudflared)',
    required: false,
    // Optional, but worth having: pressing Enter installs it. A decline or a
    // failed install never affects the ARI install itself.
    defaultYes: true,
    // Every install path above puts the binary on PATH (brew, winget, the
    // package repos, /usr/local/bin), so "exit 0 but not detected" is a real
    // failure here — report it as one rather than a green tick.
    verifyAfterInstall: true,
    // Linux uses Cloudflare's signed package repos (same shape as the gh
    // entry): signed packages, future upgrades via the package manager, and
    // no architecture guessing. Plain string concatenation on purpose — a
    // stray `${...}` inside a template literal here would be a JS error, and
    // every step is &&-chained so a failed download fails the whole command.
    installCmds: {
      darwin: 'brew install cloudflared',
      win32: 'winget install -e --id Cloudflare.cloudflared --source winget --accept-source-agreements --accept-package-agreements',
      linux: {
        apt:
          'sudo mkdir -p --mode=0755 /usr/share/keyrings && ' +
          'curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null && ' +
          "echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' | sudo tee /etc/apt/sources.list.d/cloudflared.list >/dev/null && " +
          'sudo apt-get update && sudo apt-get install -y cloudflared',
        dnf:
          "sudo dnf install -y 'dnf-command(config-manager)' && " +
          'sudo dnf config-manager --add-repo https://pkg.cloudflare.com/cloudflared.repo && ' +
          'sudo dnf install -y cloudflared',
        zypper:
          'sudo zypper --non-interactive addrepo -f https://pkg.cloudflare.com/cloudflared.repo cloudflared; ' +
          'sudo zypper --non-interactive --gpg-auto-import-keys install cloudflared',
        pacman: 'sudo pacman -S --noconfirm cloudflared',
      },
      // Unknown Linux package manager: static binary from GitHub releases.
      // Undefined when the CPU architecture has no release asset, which makes
      // the installer print "No install method" and skip — never a broken command.
      fallback: getLinuxReleaseArch()
        ? 'curl -fsSL -o /tmp/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-' + getLinuxReleaseArch() +
          ' && sudo install -m 755 /tmp/cloudflared /usr/local/bin/cloudflared && rm -f /tmp/cloudflared'
        : undefined,
    },
    detect: detectCloudflared,
    description: 'Share your local ARI over the internet with ./ari start --tunnel (Cloudflare Quick Tunnel).',
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    // Optional, and Enter skips it: ARI works with any AI assistant, or none.
    required: false,
    installCmds: {
      darwin: 'brew install --cask claude-code',
      // The native installer: no npm and no sudo, and it can update itself
      // (a sudo npm install could not).
      linux: 'curl -fsSL https://claude.ai/install.sh | bash',
      fallback: npmGlobalInstall('@anthropic-ai/claude-code'),
    },
    // sh has no pipefail: a failed download pipes nothing into bash, which
    // exits 0. detectClaudeCode finds every native install, so one that exits
    // 0 and is not detected has failed.
    verifyAfterInstall: PLATFORM === 'linux',
    detect: detectClaudeCode,
    description: 'AI-powered coding assistant for building and customizing ARI.',
  },
];

// ── Installation Loop ───────────────────────────────────────────────────────

// The question asked before installing a tool, and what Enter answers.
// Required tools default to Yes; optional ones default to No unless the
// entry opts in with `defaultYes` (cloudflared).
function installPrompt(tool) {
  return {
    label: tool.required ? `Install ${tool.name}?` : `Install ${tool.name}? ${dim('(optional)')}`,
    defaultYes: tool.defaultYes ?? tool.required,
  };
}

async function installTools() {
  // Pick up tools installed in a previous run of this script — Node inherits
  // process.env.PATH from the parent shell at startup, which may predate
  // those installs.
  refreshWindowsPath();
  ensureWindowsPostgresPath();
  ensureWindowsAriBinPath();

  const results = [];
  const total = TOOLS.length;

  for (let i = 0; i < TOOLS.length; i++) {
    const tool = TOOLS[i];
    showStepHeader(i + 1, total, tool.name);

    const status = tool.detect();

    if (status.installed) {
      console.log(`  ${SYM_CHECK} ${tool.name} v${status.version || '?'} already installed`);
      results.push({ ...tool, status: 'installed', version: status.version });
      continue;
    }

    console.log(`  ${dim(tool.description)}`);
    console.log('');

    // Windows tools without a reliable winget/choco package: download the
    // prebuilt amd64 binary directly from the project's GitHub releases.
    const isWinGithubBinary =
      PLATFORM === 'win32' && (tool.id === 'pgweb' || tool.id === 'supabase');

    const cmd = isWinGithubBinary ? '<download from GitHub releases>' : getInstallCmd(tool.installCmds);
    if (!cmd) {
      console.log(`  ${SYM_WARN} ${yellow(`No install method for ${tool.name} on ${platformLabel()}.`)}`);
      results.push({ ...tool, status: 'skipped', version: null });
      continue;
    }

    const { label, defaultYes } = installPrompt(tool);
    const shouldInstall = await askYesNo(label, defaultYes);

    if (!shouldInstall) {
      if (tool.required) {
        console.log(`  ${SYM_WARN} ${yellow(`${tool.name} is required — you may need it later.`)}`);
      } else {
        console.log(`  ${SYM_DASH} Skipped ${tool.name}`);
      }
      results.push({ ...tool, status: 'skipped', version: null });
      continue;
    }

    const spinner = new Spinner();
    // sudo writes its password prompt to /dev/tty, which the spinner would
    // overwrite with \r — leaving the user staring at an apparently-frozen
    // "Installing…" line. Stream output so the prompt is visible and they can
    // type their password.
    const needsSudo = PLATFORM === 'linux' && typeof cmd === 'string' && /(^|[\s;&|])sudo(\s|$)/.test(cmd);
    const streamMode = (!!tool.streamOutput || needsSudo) && !isWinGithubBinary;
    if (streamMode) {
      console.log(`  ${dim('Installing ' + tool.name + '…')}`);
      if (needsSudo) {
        console.log(`  ${dim('Note: sudo may prompt for your password.')}`);
      } else {
        console.log(`  ${dim('Note: The windows PostgreSQL installer can be silent for 1–5 minutes while the installer unpacks. This is normal.')}`);
      }
      console.log('');
    } else {
      spinner.start(`Installing ${tool.name}…`);
    }

    try {
      if (isWinGithubBinary) {
        if (tool.id === 'pgweb') await installPgwebWindows();
        else if (tool.id === 'supabase') await installSupabaseCliWindows();
      } else if (streamMode) {
        await spawnShellAsync(cmd);
      } else {
        await runAsync(cmd);
      }
      // Refresh PATH so the just-installed binary is visible to subsequent
      // detect()/run() calls in this same Node process.
      refreshWindowsPath();
      ensureWindowsPostgresPath();
      ensureWindowsAriBinPath();
      const after = tool.detect();
      if (!after.installed && tool.verifyAfterInstall) {
        // An install command can exit 0 without leaving a working binary.
        // Tools that opt in are never reported "installed" on the exit code
        // alone — route through the failure path below, which re-detects and
        // prints the manual command.
        throw new Error(`${tool.name} is still not detected after the install command finished.`);
      }
      if (!after.installed) {
        // Legitimately possible for tools whose install location isn't on
        // this process's PATH yet (`go install` → $GOPATH/bin, npm's global
        // bin dir): say so instead of claiming a version we couldn't read.
        spinner.success(`${tool.name} installed ${dim('— not on PATH in this terminal yet; open a new terminal to use it')}`);
      } else {
        spinner.success(`${tool.name} ${after.version ? `v${after.version}` : ''} installed`);
      }
      results.push({ ...tool, status: 'installed', version: after.version });
      tool.afterInstall?.();
    } catch (err) {
      // winget returns non-zero when the package is already installed at the
      // current version. Re-detect: if the binary is actually there, the
      // "failure" was just winget being noisy about a no-op.
      refreshWindowsPath();
      ensureWindowsPostgresPath();
      ensureWindowsAriBinPath();
      const recheck = tool.detect();
      if (recheck.installed) {
        spinner.success(`${tool.name} ${recheck.version ? `v${recheck.version}` : ''} already installed`);
        results.push({ ...tool, status: 'installed', version: recheck.version });
        tool.afterInstall?.();
      } else {
        spinner.error(`Failed to install ${tool.name}`);
        // Show enough lines to surface the underlying installer error (winget,
        // EDB, etc.) without flooding the screen.
        console.log(`  ${dim(err.message.split('\n').slice(0, 12).join('\n  '))}`);
        console.log('');
        console.log(`  ${dim('You can try running this manually:')}`);
        // Redacted: the Windows Postgres command embeds the superuser password,
        // and this output lands in the PowerShell transcript that the docs tell
        // users to share when reporting issues.
        console.log(`  ${DIM_BLUE}${cmd.split(POSTGRES_PASSWORD).join('***')}${RESET}`);
        const upgrade = pacmanUpgradeCmd(cmd, { omarchy: () => !!run('command -v omarchy') });
        if (upgrade) {
          console.log('');
          console.log(`  ${dim("If pacman couldn't download a package, update your system first:")}`);
          console.log(`  ${DIM_BLUE}${upgrade}${RESET}`);
        }
        results.push({ ...tool, status: 'failed', version: null });
      }
    }
  }

  return results;
}

// Shell-active characters that must never appear in a path we interpolate
// into an exec'd command string (even inside double quotes, sh expands $(...)
// and backticks).
//
// Windows differs: `\` separates folders there, `'` is an ordinary character
// inside cmd.exe's double quotes (C:\Users\O'Brien), and `%` expands.
const UNSAFE_PATH_CHARS = {
  posix: /["'`$\\;|&<>\n\r]/,
  win32: /["`$%;|&<>\n\r]/,
};

function isUnsafeInstallPath(target, platform = process.platform) {
  return (platform === 'win32' ? UNSAFE_PATH_CHARS.win32 : UNSAFE_PATH_CHARS.posix).test(target);
}

// ── Setup ARI ───────────────────────────────────────────────────────

// Is this path unusable as a fresh install folder? True for a folder with
// anything in it, and also for a file, or a folder that can't be read — none
// of them is a place a clone can go.
function isPathInUse(target) {
  if (!fs.existsSync(target)) return false;
  try {
    return !fs.statSync(target).isDirectory() || fs.readdirSync(target).length > 0;
  } catch {
    return true;
  }
}

// The remote is named upstream from the start (the public ARI repo), leaving
// origin free for the user's own repository. Naming it at clone time, rather
// than renaming afterwards, also works when the user's git is configured with
// a different default remote name.
// Is this folder a copy of ARI? By its files, which every release has: the
// package.json name has changed before, and a fork can change it again.
function isAriCheckout(dir) {
  return ['package.json', 'lib/db/setup.sql'].every((file) => fs.existsSync(path.join(dir, file)));
}

function manualCloneCommand(branch, repoUrl, targetDir) {
  const branchFlag = branch !== 'main' ? ` --branch ${branch}` : '';
  return `git clone --origin upstream${branchFlag} ${repoUrl}${targetDir ? ` "${targetDir}"` : ''}`;
}

/**
 * Ask where ARI goes, clone it there and put it on the requested release.
 *
 * Returns { cloned, dir, depsInstalled } or, for a failure that must end the
 * install, { cloned: false, dir: null, fatal: [headline, ...details] }.
 *
 * The options exist for the tests (tests/unit/scripts/install.lab.test.ts); the
 * installer itself calls this with none.
 */
async function cloneAndSetup({
  version = ARI_VERSION,
  branch = ARI_BRANCH,
  repoUrl = ARI_REPO_URL,
  ask = askQuestion,
  confirm = askYesNo,
  install = installDependencies,
  lookupTimeoutMs = 20000,
} = {}) {
  console.log('');
  hr();
  console.log(`  ${blue('Setup ARI')}`);
  hr();

  // A release asked for by name is delivered or the install fails; it is never
  // swapped for another version.
  const wantsNamedRelease = branch === 'main' && RELEASE_TAG_RE.test(version);
  const fatal = (...messages) => ({ cloned: false, dir: null, fatal: messages });

  // Find out now whether that release exists, before anything is cloned. A
  // lookup that fails or times out is not proof it's missing, so the install
  // carries on: the clone reports network problems properly, and
  // pinToRelease() below still refuses to deliver a different version.
  if (wantsNamedRelease) {
    console.log(`  ${dim(`Checking that ARI ${version} is a released version…`)}`);
    const found = run(`git ls-remote --tags --refs "${repoUrl}" refs/tags/${version}`, { timeout: lookupTimeoutMs });
    if (found !== null && found.trim() === '') {
      return fatal(
        `ARI ${version} is not a released version. ARI was not installed.`,
        'See the available releases at https://github.com/ARIsoftware/ARI/tags, or leave ARI_VERSION unset to install the latest one.',
      );
    }
  }

  const defaultDir = path.join(os.homedir(), 'ARI');
  const answer = await ask(`  Where would you like to install ARI? ${dim(`[${defaultDir}]`)} `);
  let targetDir = answer || defaultDir;

  // Expand ~ to home directory
  if (targetDir.startsWith('~')) {
    targetDir = path.join(os.homedir(), targetDir.slice(1));
  }

  // Resolve to absolute path
  targetDir = path.resolve(targetDir);

  // The path is interpolated into shell strings (git clone "..."); inside
  // double quotes sh still expands $(...) and backticks, so reject shell-
  // active characters outright — they're pathological in an install path.
  if (isUnsafeInstallPath(targetDir)) {
    console.log(`  ${SYM_CROSS} ${red('Install path contains unsupported characters. Skipping clone.')}`);
    return { cloned: false, dir: null };
  }

  // Check if target exists
  if (fs.existsSync(targetDir)) {
    const packageJson = path.join(targetDir, 'package.json');
    // A release asked for by name needs a folder of its own. An existing
    // project is somebody's copy at whatever version it happens to hold: the
    // installer neither moves it to another version nor passes it off as the
    // one requested. It offers a different folder instead (below).
    if (fs.existsSync(packageJson) && wantsNamedRelease) {
      console.log(`  ${SYM_WARN} ${yellow('Directory already exists and contains a project.')}`);
      console.log(`  ${dim(`ARI ${version} will be installed into a new folder, leaving that one as it is.`)}`);
    } else if (fs.existsSync(packageJson) && !isAriCheckout(targetDir)) {
      console.log(`  ${SYM_WARN} ${yellow('That folder holds another project, not ARI. It will be left as it is.')}`);
    } else if (fs.existsSync(packageJson)) {
      console.log(`  ${SYM_WARN} ${yellow('Directory already exists and contains ARI.')}`);
      const useExisting = await confirm('Use existing directory?', true);
      if (useExisting) {
        console.log(`  ${SYM_CHECK} Using existing directory: ${dim(targetDir)}`);
        return await install(targetDir);
      }
    }

    // Find an alternative name
    let counter = 2;
    let altDir = `${targetDir}-${counter}`;
    while (fs.existsSync(altDir)) {
      counter++;
      altDir = `${targetDir}-${counter}`;
    }
    console.log(`  ${SYM_WARN} ${yellow(`${targetDir} already exists.`)}`);
    const altAnswer = await ask(`  Use ${dim(altDir)} instead? [Y/n] `);
    if (isYes(altAnswer, true)) {
      targetDir = altDir;
    } else {
      const custom = await ask('  Enter a custom path: ');
      if (!custom) {
        console.log(`  ${SYM_CROSS} ${red('No path provided. Skipping clone.')}`);
        return { cloned: false, dir: null };
      }
      targetDir = custom.startsWith('~') ? path.join(os.homedir(), custom.slice(1)) : path.resolve(custom);
      if (isUnsafeInstallPath(targetDir)) {
        console.log(`  ${SYM_CROSS} ${red('Install path contains unsupported characters. Skipping clone.')}`);
        return { cloned: false, dir: null };
      }
      // The path typed here gets no second round of questions. With a named
      // release, a path that is already in use ends the install rather than
      // letting a failed clone be reported as a finished one.
      if (wantsNamedRelease && isPathInUse(targetDir)) {
        return fatal(
          `${targetDir} already exists and is in use, so ARI ${version} was not installed. Nothing was changed.`,
          'Run the installer again and choose a folder that does not exist yet.',
        );
      }
    }
  }

  // Clone
  const spinner = new Spinner();
  spinner.start('Cloning ARI repository…');

  try {
    await runAsync(manualCloneCommand(branch, repoUrl, targetDir));
  } catch (err) {
    spinner.error('Failed to clone ARI repository');
    console.log(`  ${dim(err.message.split('\n').slice(0, 3).join('\n  '))}`);
    console.log('');
    if (wantsNamedRelease) {
      // Whatever is or isn't in that folder, it is not the release asked for.
      return fatal(
        `ARI ${version} was not installed: it could not be downloaded to ${targetDir}.`,
        'The message from git is shown above. Fix that and run the installer again.',
      );
    }
    console.log(`  ${dim('You can try cloning manually:')}`);
    console.log(`  ${DIM_BLUE}${manualCloneCommand(branch, repoUrl, targetDir)}${RESET}`);
    return { cloned: false, dir: null };
  }

  let installed = branch !== 'main' ? ` (branch: ${branch})` : '';
  let pinWarning = null;
  if (branch === 'main' && version === 'edge') {
    installed = ' (edge: latest main)';
  } else if (branch === 'main') {
    const pinned = pinToRelease(targetDir, version);
    if (pinned.ok) {
      installed = ` (version ${pinned.version})`;
    } else if (version !== 'latest') {
      // Asked for by name and not delivered: stop. Carrying on would set up
      // and migrate a database for a version the user did not choose.
      spinner.error(`Could not install ARI ${version}`);
      return fatal(
        `${pinned.reason} ARI was not installed.`,
        `The folder ${targetDir} holds the latest code from main and has not been set up.`,
        'Remove it and run the installer again, or leave ARI_VERSION unset to install the latest release.',
      );
    } else {
      pinWarning = pinned.reason;
    }
  }
  spinner.success(`ARI cloned to ${dim(targetDir)}${installed}`);
  if (pinWarning) {
    console.log(`  ${SYM_WARN} ${yellow(pinWarning)}`);
    console.log(`  ${dim('Installed the latest code from main instead. Run ./ari update later to move to a release.')}`);
  }

  return await install(targetDir);
}

/**
 * Move a freshly cloned `main` onto a release so new installs start on
 * released code rather than whatever main's tip holds. The clone already
 * brought every tag, so this needs no network. `checkout -B` keeps the branch
 * named main and tracking upstream/main, which `./ari update` relies on.
 *
 * Only ever called on a clone this installer just made — never on an existing
 * directory, where moving the branch could drop the user's commits.
 *
 * Never throws: any problem returns { ok: false, reason } and leaves the
 * working main checkout in place. The caller decides what that means — the
 * default "latest" falls back to main, a release asked for by name does not.
 * SYNC: release-tag rules mirror
 * scripts/lib/update-target.js, which this standalone file cannot import.
 */
function pinToRelease(targetDir, requested = ARI_VERSION) {
  const listed = run('git tag -l --sort=-v:refname', { cwd: targetDir });
  const releases = (listed || '').split('\n').map((name) => name.trim()).filter((name) => RELEASE_TAG_RE.test(name));

  if (releases.length === 0) {
    return { ok: false, reason: 'No ARI releases were found in the repository.' };
  }
  const version = requested === 'latest' ? releases[0] : releases.find((name) => name === requested);
  if (!version) {
    return { ok: false, reason: `ARI ${requested} is not a released version (latest is ${releases[0]}).` };
  }

  // rev-list resolves an annotated tag to its commit without the `^{commit}`
  // suffix, whose caret is an escape character in cmd.exe.
  const sha = run(`git rev-list -n 1 refs/tags/${version}`, { cwd: targetDir });
  if (!sha || !/^[0-9a-f]{40,64}$/.test(sha)) {
    return { ok: false, reason: `Could not resolve ARI ${version}.` };
  }
  if (run(`git checkout -q -B main ${sha}`, { cwd: targetDir }) === null) {
    return { ok: false, reason: `Could not switch to ARI ${version}.` };
  }
  return { ok: true, version };
}

async function installDependencies(targetDir) {
  console.log('');
  console.log(`  ${dim('Installing dependencies (this may take a minute)…')}`);
  console.log('');

  try {
    await spawnAsync('pnpm install', [], { stdio: 'inherit', cwd: targetDir, shell: true });
    console.log('');
    console.log(`  ${SYM_CHECK} Dependencies installed`);
    return { cloned: true, dir: targetDir, depsInstalled: true };
  } catch (err) {
    console.log('');
    console.log(`  ${SYM_CROSS} ${red('Failed to install dependencies')}`);
    console.log(`  ${dim(err.message)}`);
    console.log('');
    console.log(`  ${dim('You can try running this manually:')}`);
    const cdFlag = PLATFORM === 'win32' ? 'cd /d' : 'cd';
    console.log(`  ${DIM_BLUE}${cdFlag} "${targetDir}" && pnpm install${RESET}`);
    console.log('');
    console.log(`  ${dim('If the error above says EPERM or "operation not permitted", security software')}`);
    console.log(`  ${dim('(e.g. Bitdefender Safe Files, Windows Controlled folder access) may be blocking')}`);
    console.log(`  ${dim('this folder: allow pnpm in it, or install ARI into another folder.')}`);
    return { cloned: true, dir: targetDir, depsInstalled: false };
  }
}

// ── Local Supabase Setup ───────────────────────────────────────────────────

function parseSupabaseEnv(targetDir) {
  const raw = run('supabase status -o env', { cwd: targetDir });
  if (!raw) return null;

  const vars = {};
  for (const line of raw.split('\n')) {
    const match = line.match(/^([A-Z_]+)="?(.*?)"?$/);
    if (match) vars[match[1]] = match[2];
  }
  return vars;
}

// SYNC: env key mapping is duplicated in the embedded cli.js writeEnvFile(). Keep both in sync.
function generateEnvFile(targetDir, supabaseVars) {
  const envPath = path.join(targetDir, '.env.supabase.local');

  // Only write keys that have values. Writing empty `KEY=` lines causes
  // dotenv (with override: true in next.config.mjs) to overwrite values from
  // .env.local with empty strings, which would break the client bundle.
  const mappings = [
    ['NEXT_PUBLIC_SUPABASE_URL', supabaseVars.API_URL],
    ['NEXT_PUBLIC_SUPABASE_ANON_KEY', supabaseVars.ANON_KEY],
    ['SUPABASE_SERVICE_ROLE_KEY', supabaseVars.SERVICE_ROLE_KEY],
    ['DATABASE_URL', supabaseVars.DB_URL],
  ];
  const envContent = mappings
    .filter(([, value]) => value)
    .map(([key, value]) => key + '=' + value)
    .join('\n') + '\n';

  fs.writeFileSync(envPath, envContent, { mode: 0o600 });
  try { fs.chmodSync(envPath, 0o600); } catch { /* overwrite keeps old mode otherwise */ }
  return { databaseUrl: supabaseVars.DB_URL };
}

async function runSetupSql(targetDir, databaseUrl) {
  const setupSqlPath = path.join(targetDir, 'lib', 'db', 'setup.sql');
  if (!fs.existsSync(setupSqlPath)) return false;

  try {
    const sql = fs.readFileSync(setupSqlPath, 'utf8');
    const client = pgClientFor(targetDir, databaseUrl);
    await client.connect();
    await client.query(sql);
    await client.end();
    return true;
  } catch (err) {
    // Fallback: try psql at known locations.
    const candidates = ['psql'];
    if (process.platform === 'darwin') {
      candidates.push('/opt/homebrew/opt/libpq/bin/psql');
    } else if (process.platform === 'win32') {
      const winExe = findWindowsPsqlExe();
      if (winExe) candidates.push(`"${winExe}"`);
    }
    for (const psql of candidates) {
      // Password via PGPASSWORD, not argv — command lines are visible in
      // process listings. URL parse failure falls back to the original string.
      let psqlUrl = databaseUrl;
      let psqlEnv = process.env;
      try {
        const u = new URL(databaseUrl);
        if (u.password) {
          psqlEnv = { ...process.env, PGPASSWORD: decodeURIComponent(u.password) };
          u.password = '';
          psqlUrl = u.toString();
        }
      } catch { /* keep originals */ }
      const psqlResult = run(`${psql} "${psqlUrl}" -f "${setupSqlPath}"`, { env: psqlEnv });
      if (psqlResult !== null) return true;
    }
    throw err;
  }
}

async function waitUntil(check, timeoutMs, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return true;
}

// Like runAsync but streams output to terminal (stdio: 'inherit') instead of capturing it
function spawnAsync(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, opts);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} exited with code ${code}`));
    });
    child.on('error', reject);
  });
}

// Run a full shell command string with stdout/stderr streamed live to the
// user's terminal. Used for slow installs (e.g. Postgres) where winget +
// installer progress is the most informative thing we can show.
//
// shell: true is critical — it tells Node to hand the command string to
// the platform shell (cmd.exe on Windows, /bin/sh on Unix) without
// applying CRT-style argument escaping. That preserves nested quotes in
// patterns like `winget --override "--mode unattended ..."` which would
// otherwise be mangled when bouncing through `spawn('cmd', ['/c', ...])`.
function spawnShellAsync(cmdString, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmdString, [], { shell: true, stdio: 'inherit', ...opts });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Exit code: ${code}`));
    });
    child.on('error', reject);
  });
}

// Printed on Windows when no postgres password that works was given: the
// PostgreSQL already installed here keeps the password it was installed with
// (winget's --superpassword never reaches an existing install). Hoisted out
// of windowsAdminAccess() to keep it scannable.
// `pg` is what pickWindowsPostgres() returns: the install that rejected us.
function printWindowsAuthRecovery(pg) {
  console.log(`  ${SYM_CROSS} ${red("Couldn't sign in to PostgreSQL as postgres.")}`);
  console.log(`  ${dim('PostgreSQL was already installed on this machine, with its own password.')}`);
  console.log(`  ${dim('Re-run this installer in a terminal and type that password when asked,')}`);
  console.log(`  ${dim('or set ARI_POSTGRES_PASSWORD to it. ARI does not save it.')}`);
  console.log('');
  console.log(`  ${dim("If nobody knows that password:")}`);
  console.log(`  ${dim('  1. Uninstall PostgreSQL and re-run this installer:')}`);
  console.log(`  ${dim(`       winget uninstall PostgreSQL.PostgreSQL.${pg.version}`)}`);
  console.log(`  ${dim('     Warning: this affects every database in this PostgreSQL, including')}`);
  console.log(`  ${dim('     ones other apps use. Back them up first (pg_dumpall).')}`);
  console.log('');
  console.log(`  ${dim('  2. Reset the postgres password manually (as Administrator):')}`);
  console.log(`  ${dim(`       Stop-Service ${pg.service}`)}`);
  console.log(`  ${dim(`       # In ${pg.dataDir}\\pg_hba.conf,`)}`);
  console.log(`  ${dim('       # change "scram-sha-256" → "trust" on host/local lines.')}`);
  console.log(`  ${dim(`       Start-Service ${pg.service}`)}`);
  console.log(`  ${dim('       psql -U postgres -h 127.0.0.1 -d postgres -c \"ALTER USER postgres PASSWORD \'<pwd>\';\"')}`);
  console.log(`  ${dim('       # Revert pg_hba.conf, restart service.')}`);
  console.log(`  ${dim('       # Then re-run this installer and enter the new password.')}`);
}

// SYNC: formatEnvValue() and upsertEnvVars() are copies of the ones in
// lib/env-file.ts, which this standalone file cannot import (see the comments
// there). tests/unit/scripts/install.test.ts runs both copies on the same input.
const ENV_QUOTES = ["'", '`', '"', ''];

function readsBackAs(value, quote) {
  if (quote === '') return !/^['"`\s]|\s$|#/.test(value);
  return !value.includes(quote) && !value.endsWith('\\') && (quote !== '"' || !/\\[nr]/.test(value));
}

function formatEnvValue(value) {
  const sanitized = value.replace(/[\x00\r\n]/g, '');
  if (/^[A-Za-z0-9_\-./:@]*$/.test(sanitized)) return sanitized;
  const quote = ENV_QUOTES.find((q) => readsBackAs(sanitized, q)) ?? '';
  return `${quote}${sanitized.replace(/\$/g, '\\$')}${quote}`;
}

// Upsert KEY=VALUE pairs in a dotenv-format string. null value removes the key.
function upsertEnvVars(source, updates) {
  const lines = source.split(/\r?\n/);
  const seen = new Set();

  const result = [];
  for (const line of lines) {
    // dotenv also accepts an `export ` prefix; such a line is updated in place.
    const match = line.match(/^\s*(export\s+)?([A-Z_][A-Z0-9_]*)\s*=/);
    if (match && Object.prototype.hasOwnProperty.call(updates, match[2])) {
      const key = match[2];
      seen.add(key);
      const nextValue = updates[key];
      if (nextValue === null) {
        continue;
      }
      result.push(`${match[1] ? 'export ' : ''}${key}=${formatEnvValue(nextValue)}`);
      continue;
    }
    result.push(line);
  }

  const appended = [];
  for (const [key, value] of Object.entries(updates)) {
    if (seen.has(key) || value === null) continue;
    appended.push(`${key}=${formatEnvValue(value)}`);
  }

  if (appended.length > 0) {
    while (result.length > 0 && result[result.length - 1].trim() === '') {
      result.pop();
    }
    if (result.length > 0) {
      result.push('');
    }
    result.push(...appended);
  }

  let output = result.join('\n');
  if (!output.endsWith('\n')) output += '\n';
  return output;
}

// One assignment, as the dotenv parse() that Next.js loads env files into ARI
// with reads it: its pattern, copied because this standalone file cannot
// import it.
const ENV_LINE = /^\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?$/gm;

// The value of `key` in dotenv text as dotenv's parse() reads it, before
// Next.js expands variables in it; null when the key is absent.
function readEnvValue(text, key) {
  let value = null;
  for (const [, name, raw = ''] of text.replace(/\r\n?/g, '\n').matchAll(ENV_LINE)) {
    if (name !== key) continue;
    const trimmed = raw.trim();
    value = trimmed.replace(/^(['"`])([\s\S]*)\1$/gm, '$2');
    if (trimmed[0] === '"') value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
  }
  return value;
}

function readTextFile(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// The DATABASE_URL a re-run finds in .env.local text for `dbMode`: { url } as
// ARI gets it, { unreadable: true } when it refers to other variables, or
// null when there is none (absent, empty, or another mode's: see
// writeInstallerEnvFile). Next.js replaces $NAME and ${NAME} (a `$` without
// a backslash before it) with variables from the environment or other env
// files, which the installer can't know; `\$` is a plain `$`.
function existingDatabaseUrl(text, dbMode) {
  const mode = readEnvValue(text, 'ARI_DB_MODE');
  const written = readEnvValue(text, 'DATABASE_URL');
  if (!written || (mode && mode !== dbMode)) return null;
  if (/(?<!\\)\$\{?\w/.test(written)) return { unreadable: true };
  return { url: written.replace(/\\\$/g, '$') };
}

// next.config.mjs and ./ari load .env.supabase.local over .env.local in every
// database mode, so one left from Local Supabase would keep ARI on that
// database. Renamed, not deleted; `./ari start` writes a new one in Local
// Supabase mode.
function setAsideSupabaseEnv(targetDir) {
  const file = path.join(targetDir, '.env.supabase.local');
  if (!fs.existsSync(file)) return;
  const backup = `.env.supabase.local-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.renameSync(file, path.join(targetDir, backup));
  console.log(`  ${SYM_DASH} Local Supabase settings set aside in ${backup}`);
}

// Writes .env.local for the chosen database mode. An existing file is updated
// in place, after a backup: only ARI_DB_MODE and DATABASE_URL change, and an
// existing BETTER_AUTH_SECRET is never replaced — it keys the encryption of
// stored API keys (lib/crypto.ts), so a new one would make them unreadable.
// `dbUrl` null keeps the DATABASE_URL already there only while the mode
// stays the same.
function writeInstallerEnvFile(targetDir, { dbMode, dbUrl = null }) {
  if (dbMode !== 'supabaselocal') setAsideSupabaseEnv(targetDir);
  const envLocalPath = path.join(targetDir, '.env.local');
  const newSecret = () => crypto.randomBytes(32).toString('base64');
  const existing = readTextFile(envLocalPath);

  let content;
  if (existing !== null) {
    const updates = { ARI_DB_MODE: dbMode };
    // A database from another mode isn't this mode's: drop it, so /welcome
    // asks again instead of ARI quietly running on the old one. A file
    // without ARI_DB_MODE predates it and keeps what it has.
    const previousMode = readEnvValue(existing, 'ARI_DB_MODE');
    if (dbUrl) updates.DATABASE_URL = dbUrl;
    else if (previousMode && previousMode !== dbMode) updates.DATABASE_URL = null;
    if (!readEnvValue(existing, 'BETTER_AUTH_SECRET')) updates.BETTER_AUTH_SECRET = newSecret();
    content = upsertEnvVars(existing, updates);
    if (content === existing) return;
    // Only its owner may read it, nor its backup: a copy keeps the
    // original's permissions, and writeFileSync's mode applies only to a
    // file it creates.
    try { fs.chmodSync(envLocalPath, 0o600); } catch { /* another user's file */ }
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(envLocalPath, path.join(targetDir, `.env.local-backup-${timestamp}`));
  } else {
    const lines = [
      '# ARI Environment Configuration',
      '# Generated by ARI installer',
      '',
      `ARI_DB_MODE=${dbMode}`,
      '',
    ];
    if (dbUrl) {
      lines.push('# Database', `DATABASE_URL=${dbUrl}`, 'DATABASE_POOL_MAX=', '');
    }
    lines.push(
      '# Better Auth',
      `BETTER_AUTH_SECRET=${newSecret()}`,
      'BETTER_AUTH_URL=http://localhost:3000',
      '',
      '# App URL',
      'NEXT_PUBLIC_APP_URL=http://localhost:3000',
      '',
      '# Backup operations',
      'ALLOW_BACKUP_OPERATIONS=true',
      '',
    );
    content = lines.join('\n');
  }

  fs.writeFileSync(envLocalPath, content, { mode: 0o600 });
}

// The answer to "Which database setup would you like?": Enter or 1 is local
// PostgreSQL, 2 local Supabase, 3 Supabase Cloud. Null for anything else,
// which is asked again rather than taken as the default.
function parseDatabaseChoice(answer) {
  const choice = String(answer).trim();
  if (choice === '' || choice === '1') return 'postgres';
  if (choice === '2') return 'supabaselocal';
  if (choice === '3') return 'supabasecloud';
  return null;
}

// Local Supabase needs the Supabase CLI. The tool steps install it on macOS
// and Windows; on Linux it is offered here, to those who choose this mode.
async function ensureSupabaseCli() {
  if (detectSupabaseCli().installed) return true;
  if (PLATFORM === 'linux' && await askYesNo('Local Supabase needs the Supabase CLI. Install it now? (uses sudo)', true)) {
    try {
      await installSupabaseCliLinux();
      if (detectSupabaseCli().installed) return true;
    } catch (err) {
      console.log(`  ${SYM_CROSS} ${red(err.message)}`);
    }
  }
  console.log(`  ${SYM_WARN} ${yellow('Local Supabase cannot run without the Supabase CLI. Choose another database setup,')}`);
  console.log(`  ${yellow('or install it from https://supabase.com/docs/guides/local-development and run this again.')}`);
  return false;
}

async function chooseDatabaseMode({ ask = askQuestion, supabaseReady = ensureSupabaseCli } = {}) {
  console.log('');
  hr();
  console.log(`  ${blue('Database Setup')}`);
  hr();
  console.log('');
  console.log('  Which database setup would you like?');
  console.log('');
  console.log(`    ${green('1.')} Local PostgreSQL ${dim('(default)')}`);
  console.log(`       ${dim('Uses PostgreSQL directly. No Docker required.')}`);
  console.log('');
  console.log(`    ${green('2.')} Local Supabase ${dim('(requires Docker)')}`);
  console.log(`       ${dim('Runs a full Supabase stack in Docker containers.')}`);
  if (PLATFORM === 'win32') {
    console.log(`       ${dim('On Windows: install Docker Desktop first and have it running.')}`);
  }
  console.log('');
  console.log(`    ${green('3.')} Supabase Cloud`);
  console.log(`       ${dim('Connect to a Supabase.com project. Configure on first launch.')}`);
  console.log('');

  for (;;) {
    const mode = parseDatabaseChoice(await ask(`  ${dim('Enter choice [1/2/3]:')} `));
    if (mode === 'supabaselocal' && !(await supabaseReady())) continue;
    if (mode) return mode;
    console.log(`  ${SYM_WARN} ${yellow('Please enter 1, 2 or 3, or press Enter for 1.')}`);
  }
}

// ── ARI's own database login (Linux and Windows) ─────────────────────────────
//
// ARI connects as role "ari", the owner of database "ari". It may create
// roles, which lib/db/app-role.ts needs to set up the restricted ari_app role,
// and set session_replication_role, which setup.sql and backup import set.
// PostgreSQL 15+ can grant that one setting, so "ari" is not a superuser
// there; older versions cannot, so there it is one. The postgres superuser is
// used only to create it — through sudo on Linux, with its password on
// Windows — and that password is never saved. macOS keeps Homebrew's setup,
// where the user's own account is the superuser.

const ARI_DB_ROLE = 'ari';
const ARI_DB_NAME = 'ari';
// Marks the role as made by this installer, so a re-run never takes over
// another app's login that happens to be called "ari".
const ARI_DB_ROLE_COMMENT = 'ARI database login, created by the ARI installer';

function ariDatabaseUrl(password, database = ARI_DB_NAME) {
  return `postgresql://${ARI_DB_ROLE}:${encodeURIComponent(password)}@127.0.0.1:5432/${database}`;
}

// The ari role's password from .env.local text, when its DATABASE_URL uses
// that role. Only shell-inert values are trusted, like POSTGRES_PASSWORD.
function ariPasswordFromEnv(text) {
  const url = readEnvValue(text, 'DATABASE_URL');
  const match = url && /^postgres(?:ql)?:\/\/ari:([^@]+)@/.exec(url);
  if (!match) return null;
  try {
    const password = decodeURIComponent(match[1]);
    return SAFE_PG_PASSWORD_RE.test(password) ? password : null;
  } catch {
    return null;
  }
}

function generateDbPassword() {
  return crypto.randomBytes(18).toString('base64url');
}

// The SCRAM-SHA-256 verifier Postgres stores for `password`, in the format of
// libpq's PQencryptPasswordConn. Sending this instead of the password keeps
// the password out of the server log, which records CREATE/ALTER ROLE
// statements verbatim when log_statement is set.
function scramVerifier(password, salt = crypto.randomBytes(16), iterations = 4096) {
  const salted = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
  const storedKey = crypto.createHash('sha256').update(hmac(salted, 'Client Key')).digest();
  const serverKey = hmac(salted, 'Server Key');
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

// One `psql -tA` row of the state query in readAriDatabaseState().
function parseAriDatabaseState(row) {
  const [roleExists, ownsOtherDatabases, roleIsOurs, serverVersion, owner = ''] = row.trim().split('|');
  return {
    roleExists: roleExists === 't',
    ownsOtherDatabases: ownsOtherDatabases === 't',
    roleIsOurs: roleIsOurs === 't',
    serverVersion: Number(serverVersion),
    owner: owner || null,
  };
}

// What to do with database "ari". One that belongs to another role and holds
// anything is somebody's data: the installer leaves it alone.
function decideDatabaseAction({ owner, objectCount }) {
  if (!owner) return 'create';
  if (owner === ARI_DB_ROLE) return 'use';
  if (objectCount === 0) return 'adopt';
  return 'refuse';
}

// What to do with role "ari". One this installer didn't make is never
// changed, even when its password works. Its password is changed only when
// nothing can depend on the old one: not for a role that owns another
// database, and not while another ARI install's data is in "ari".
function planAriRole({ roleExists, workingPassword, roleIsOurs, ownsOtherDatabases, databaseInUse }) {
  if (!roleExists) return 'create';
  if (!roleIsOurs) return 'refuse-not-ours';
  if (workingPassword) return 'keep';
  if (ownsOtherDatabases) return 'refuse-not-ours';
  if (databaseInUse) return 'refuse-in-use';
  return 'reset';
}

// The superuser statements for planAriRole()'s and decideDatabaseAction()'s
// answers, one per psql run: CREATE DATABASE can't share a transaction.
// `serverVersion` is server_version_num (150000 = PostgreSQL 15).
function ariSetupSql(roleAction, dbAction, verifier, serverVersion) {
  const canGrantSetting = serverVersion >= 150000;
  // NOSUPERUSER: a role made a superuser on PostgreSQL 14 or older stops
  // being one once its server is upgraded.
  const privileges = canGrantSetting ? 'LOGIN CREATEROLE NOSUPERUSER' : 'LOGIN SUPERUSER';
  const statements = [];
  if (roleAction === 'create') {
    statements.push(
      `CREATE ROLE ${ARI_DB_ROLE} ${privileges} PASSWORD '${verifier}'; ` +
      `COMMENT ON ROLE ${ARI_DB_ROLE} IS '${ARI_DB_ROLE_COMMENT}';`,
    );
  } else if (roleAction === 'reset') {
    statements.push(`ALTER ROLE ${ARI_DB_ROLE} ${privileges} PASSWORD '${verifier}';`);
  } else {
    statements.push(`ALTER ROLE ${ARI_DB_ROLE} ${privileges};`);
  }
  if (canGrantSetting) {
    statements.push(`GRANT SET ON PARAMETER session_replication_role TO ${ARI_DB_ROLE};`);
  }
  if (dbAction === 'create') {
    statements.push(`CREATE DATABASE ${ARI_DB_NAME} OWNER ${ARI_DB_ROLE};`);
  } else if (dbAction === 'adopt') {
    statements.push(`ALTER DATABASE ${ARI_DB_NAME} OWNER TO ${ARI_DB_ROLE};`);
  }
  return statements;
}

function isLocalDatabaseUrl(url) {
  try {
    const host = new URL(url).hostname;
    return ['', 'localhost', '127.0.0.1', '[::1]', '::1'].includes(host);
  } catch {
    return false;
  }
}

// The host a DATABASE_URL points at when that is another computer, else null.
function remoteDatabaseHost(url) {
  if (isLocalDatabaseUrl(url)) return null;
  try { return new URL(url).hostname || null; } catch { return null; }
}

function pgClientFor(targetDir, databaseUrl) {
  const pg = cjsRequire(path.join(targetDir, 'node_modules', 'pg'));
  // Same SSL rule as the app (lib/db/pool.ts sslConfigFor): plain for local
  // databases, TLS without CA verification for hosted ones.
  const ssl = isLocalDatabaseUrl(databaseUrl) ? false : { rejectUnauthorized: false };
  return new pg.Client({ connectionString: databaseUrl, ssl, connectionTimeoutMillis: 5000 });
}

async function canConnect(targetDir, databaseUrl) {
  let client;
  try {
    client = pgClientFor(targetDir, databaseUrl);
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    try { await client?.end(); } catch { /* already closed */ }
  }
}

// Runs SQL as a PostgreSQL superuser: the user's own account on macOS
// ({ self: true }: Homebrew's PostgreSQL makes it one), postgres through sudo
// (peer auth) on Linux, postgres with its password over TCP on Windows. The
// SQL goes in on stdin, so nothing in it shows up in process listings.
// Returns psql's output; throws with its error.
function adminSql(admin, sql, database = 'postgres') {
  const psql = `psql -X -q -tA -v ON_ERROR_STOP=1 -d ${database}`;
  let cmd = `${psql} -w -h 127.0.0.1 -U postgres`;
  // -w: a password prompt would wait unseen behind the spinner.
  if (admin.self) cmd = `${psql} -w`;
  else if (admin.password === undefined) cmd = `sudo -u postgres ${psql}`;
  const env = admin.password === undefined ? process.env : { ...process.env, PGPASSWORD: admin.password };
  try {
    // cwd: the postgres user can't read most home folders, and psql warns.
    return execSync(cmd, { input: sql, env, cwd: os.tmpdir(), encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch (e) {
    throw new Error(String(e.stderr || e.message).trim());
  }
}

function readAriDatabaseState(admin) {
  const state = parseAriDatabaseState(adminSql(admin, `
    SELECT
      EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${ARI_DB_ROLE}'),
      EXISTS (SELECT 1 FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
              WHERE r.rolname = '${ARI_DB_ROLE}' AND d.datname <> '${ARI_DB_NAME}'),
      COALESCE((SELECT shobj_description(oid, 'pg_authid') = '${ARI_DB_ROLE_COMMENT}'
                FROM pg_roles WHERE rolname = '${ARI_DB_ROLE}'), false),
      current_setting('server_version_num'),
      (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = '${ARI_DB_NAME}');
  `));
  const objectCount = state.owner ? databaseObjectCount(admin, ARI_DB_NAME) : 0;
  return { ...state, objectCount };
}

// What is in `database` at all: schemas besides public, or tables, views,
// sequences or functions in public. 0 when it is empty.
function databaseObjectCount(admin, database) {
  return Number(adminSql(admin, `
    SELECT
      (SELECT count(*) FROM pg_namespace
        WHERE nspname NOT IN ('public', 'information_schema') AND nspname NOT LIKE 'pg\\_%')
      + (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public')
      + (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public');
  `, database));
}

// sudo asks for the user's password here, in the open, rather than under a
// spinner later on.
function linuxAdminAccess() {
  if (spawnSync('sudo', ['-v'], { stdio: 'inherit' }).status === 0) return {};
  console.log(`  ${SYM_CROSS} ${red('sudo is needed to create ARI\'s database login.')}`);
  return null;
}

// Signs in to PostgreSQL as postgres over TCP with `password` (Windows):
// 'ok', 'auth' when PostgreSQL turns the password down, or psql's error.
function probePostgresPassword(password) {
  try {
    execSync('psql -X -w -h 127.0.0.1 -U postgres -d postgres -c "SELECT 1"', {
      env: { ...process.env, PGPASSWORD: password },
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return 'ok';
  } catch (e) {
    const message = String(e.stderr || e.message).trim();
    return /password authentication failed|no password supplied/i.test(message) ? 'auth' : message;
  }
}

// Windows, right after this run installed PostgreSQL: the postgres password
// it gave PostgreSQL, when this run made it up. Nothing saves it, so it's
// shown now, before a later step can fail. Not when PostgreSQL turns it
// down: the data folder of an earlier install, still in place, keeps its own.
function showNewPostgresPassword() {
  if (!POSTGRES_PASSWORD_GENERATED || probePostgresPassword(POSTGRES_PASSWORD) === 'auth') return;
  console.log(`  ${SYM_WARN} ${yellow(`PostgreSQL's postgres password, set by this install: ${POSTGRES_PASSWORD}`)}`);
  console.log(`  ${dim('ARI does not need it and has not saved it. Keep it somewhere safe.')}`);
}

// The postgres password on Windows: the one this installer gave a fresh
// PostgreSQL, else the one the user types. Null when there is none that works.
async function windowsAdminAccess() {
  const first = probePostgresPassword(POSTGRES_PASSWORD);
  if (first === 'ok') return { password: POSTGRES_PASSWORD };
  if (first !== 'auth') {
    console.log(`  ${SYM_CROSS} ${red('Could not connect to PostgreSQL as postgres.')}`);
    console.log(`  ${dim(first.split('\n').slice(0, 3).join('\n  '))}`);
    return null;
  }

  if (process.stdin.isTTY) {
    console.log(`  ${SYM_WARN} ${yellow('PostgreSQL is already installed here, with its own postgres password.')}`);
    console.log(`  ${dim('ARI uses it once to create its own "ari" login, and does not save it.')}`);
    for (let attempt = 0; attempt < 3; attempt++) {
      const password = await askSecret(`  ${dim('postgres password (Enter to skip):')} `);
      if (!password) break;
      if (probePostgresPassword(password) === 'ok') return { password };
      console.log(`  ${SYM_CROSS} ${red("That password didn't work.")}`);
    }
  }
  printWindowsAuthRecovery(detectWindowsPostgres());
  return null;
}

async function initializeSchema(targetDir, databaseUrl, result) {
  const spinner = new Spinner();
  spinner.start('Initializing database schema…');
  try {
    const ok = await runSetupSql(targetDir, databaseUrl);
    if (ok) {
      spinner.success('Database schema initialized');
      result.schemaInitialized = true;
    } else {
      spinner.error('setup.sql not found');
    }
  } catch (err) {
    spinner.error('Failed to initialize database schema');
    console.log(`  ${dim(err.message.split('\n').slice(0, 3).join('\n  '))}`);
  }
}

// Linux and Windows: create (or reuse) role "ari" and database "ari", and
// return the DATABASE_URL to use — null when that couldn't be done, after
// saying why.
async function setUpAriDatabase(targetDir, isWin) {
  const admin = isWin ? await windowsAdminAccess() : linuxAdminAccess();
  if (!admin) return null;

  const spinner = new Spinner();
  spinner.start('Setting up the "ari" database login…');
  try {
    const state = readAriDatabaseState(admin);
    const dbAction = decideDatabaseAction(state);
    if (dbAction === 'refuse') {
      spinner.error(`A database named "ari" already exists, owned by "${state.owner}", with data in it`);
      console.log(`  ${dim('The installer leaves it alone. If it belongs to an earlier ARI install, copy')}`);
      console.log(`  ${dim(`that install's DATABASE_URL into ${path.join(targetDir, '.env.local')}.`)}`);
      return null;
    }

    // A re-run of this install has the role's password in its own .env.local.
    // Another install's password is never borrowed: two installs sharing one
    // database, each with its own BETTER_AUTH_SECRET, can't read each other's
    // encrypted values.
    const candidate = ariPasswordFromEnv(readTextFile(path.join(targetDir, '.env.local')) ?? '');
    let workingPassword = null;
    if (state.roleExists && candidate) {
      const database = state.owner ? ARI_DB_NAME : 'postgres';
      if (await canConnect(targetDir, ariDatabaseUrl(candidate, database))) workingPassword = candidate;
    }

    const roleAction = planAriRole({
      roleExists: state.roleExists,
      workingPassword,
      roleIsOurs: state.roleIsOurs,
      ownsOtherDatabases: state.ownsOtherDatabases,
      databaseInUse: dbAction === 'use' && state.objectCount > 0,
    });
    if (roleAction === 'refuse-not-ours') {
      spinner.error('PostgreSQL already has a login named "ari" that this installer did not create');
      console.log(`  ${dim('The installer will not change it. Set DATABASE_URL in')}`);
      console.log(`  ${dim(`${path.join(targetDir, '.env.local')} to a database of your choice.`)}`);
      return null;
    }
    if (roleAction === 'refuse-in-use') {
      spinner.error('Database "ari" already holds another ARI install\'s data');
      console.log(`  ${dim('The installer will not share it or change its password. Keep using that')}`);
      console.log(`  ${dim('install, or set DATABASE_URL in')} ${dim(path.join(targetDir, '.env.local'))}`);
      console.log(`  ${dim('to a different database.')}`);
      return null;
    }

    const password = workingPassword ?? generateDbPassword();
    for (const sql of ariSetupSql(roleAction, dbAction, scramVerifier(password), state.serverVersion)) {
      adminSql(admin, sql);
    }
    // Password logins over TCP can still be refused by pg_hba.conf, e.g.
    // "ident" on Fedora/RHEL. Say so now rather than fail in setup.sql.
    if (!(await canConnect(targetDir, ariDatabaseUrl(password)))) {
      spinner.error('PostgreSQL refused the "ari" login from 127.0.0.1');
      console.log(`  ${dim('Its pg_hba.conf must allow password logins (scram-sha-256) on host lines')}`);
      console.log(`  ${dim('for 127.0.0.1/32. Change that, reload PostgreSQL and re-run this installer.')}`);
      return null;
    }
    spinner.success(dbAction === 'create' ? 'Database "ari" created' : 'Database "ari" ready');
    return ariDatabaseUrl(password);
  } catch (e) {
    spinner.error('Could not set up the "ari" database');
    console.log(`  ${dim(e.message.split('\n').slice(0, 3).join('\n  '))}`);
    return null;
  }
}

async function setupLocalPostgres(targetDir, { confirm = askYesNo, pgStartTimeoutMs = 30_000 } = {}) {
  console.log('');
  hr();
  console.log(`  ${blue('Local PostgreSQL Setup')}`);
  hr();

  const result = {
    pgReady: false,
    dbCreated: false,
    schemaInitialized: false,
  };

  let macFormula = null;
  // Ensure platform-specific PostgreSQL binaries are visible in this process.
  if (PLATFORM === 'darwin') {
    // Versioned formulas are not on PATH. The one that will be used goes first.
    const formula = macPostgresFormulas()[0];
    const pathEntries = process.env.PATH.split(':');
    for (const prefix of ['/opt/homebrew/opt', '/usr/local/opt']) {
      const bin = path.join(prefix, formula ?? 'libpq', 'bin');
      if (fs.existsSync(bin) && !pathEntries.includes(bin)) process.env.PATH = `${bin}:${process.env.PATH}`;
    }
    macFormula = formula ?? null;
  } else if (PLATFORM === 'win32') {
    refreshWindowsPath();
    ensureWindowsPostgresPath();
    ensureWindowsAriBinPath();
  }

  const isWin = PLATFORM === 'win32';
  const pgIsReadyCmd = isWin ? 'pg_isready -h 127.0.0.1 -q' : 'pg_isready -q';

  // .env.local is written on every exit path, so /welcome and ./ari doctor can
  // take over when a step fails. Null keeps any DATABASE_URL already there.
  const writeEnv = (dbUrl) => {
    writeInstallerEnvFile(targetDir, { dbMode: 'postgres', dbUrl });
    if (result.schemaInitialized) console.log(`  ${SYM_CHECK} .env.local written`);
    else console.log(`  ${SYM_DASH} .env.local written (database setup incomplete)`);
  };

  // 1. A DATABASE_URL on another computer (Neon, a home server) is kept,
  // before a local PostgreSQL is started or a new database made. ARI sets up
  // its tables when it starts, as it does on every start.
  const configured = existingDatabaseUrl(readTextFile(path.join(targetDir, '.env.local')) ?? '', 'postgres');
  const remoteHost = configured?.url ? remoteDatabaseHost(configured.url) : null;
  if (remoteHost) {
    const reachable = await canConnect(targetDir, configured.url);
    console.log(reachable
      ? `  ${SYM_CHECK} Keeping the database already set in .env.local (${remoteHost})`
      : `  ${SYM_WARN} ${yellow(`Could not connect to the database set in .env.local (${remoteHost}).`)}`);
    if (reachable || !(await confirm('Replace it with a new, empty local database?', false))) {
      if (!reachable) console.log(`  ${SYM_DASH} Keeping it. Check the DATABASE_URL in .env.local before starting ARI.`);
      console.log(`  ${dim('To use a local database instead, remove DATABASE_URL from .env.local and run this again.')}`);
      // Not about a PostgreSQL on this computer, so nothing to verify here.
      delete result.pgReady;
      result.dbUnchecked = true;
      writeEnv(null);
      return result;
    }
  }

  // 2. Check if PostgreSQL is running
  const pgReady = run(pgIsReadyCmd) !== null;

  if (!pgReady) {
    console.log(`  ${SYM_DASH} PostgreSQL is not running. Attempting to start…`);
    if (PLATFORM === 'darwin') {
      run(`brew services start ${macFormula ?? 'postgresql@17'}`);
    } else if (isWin) {
      run('powershell -NoProfile -Command "Get-Service postgresql-x64-* | Start-Service"');
    } else {
      run('sudo systemctl start postgresql');
    }
    // Re-check
    // `brew services` and Windows return before the server accepts connections.
    const now = await waitUntil(() => run(pgIsReadyCmd) !== null, pgStartTimeoutMs);
    if (!now) {
      console.log(`  ${SYM_CROSS} ${red('Could not start PostgreSQL.')}`);
      if (PLATFORM === 'darwin') {
        console.log(`  ${dim(`Try: brew services start ${macFormula ?? 'postgresql@17'}`)}`);
        console.log(`  ${dim('You may need to add PostgreSQL to your PATH:')}`);
        console.log(`  ${dim(`export PATH="/opt/homebrew/opt/${macFormula ?? 'postgresql@17'}/bin:$PATH"`)}`);
      } else if (isWin) {
        console.log(`  ${dim(`Try: net start ${detectWindowsPostgres().service}  (or open Services.msc)`)}`);
      } else {
        console.log(`  ${dim('Try: sudo systemctl start postgresql')}`);
      }
      writeEnv(null);
      return result;
    }
  }
  console.log(`  ${SYM_CHECK} PostgreSQL is running`);
  result.pgReady = true;

  // 3. Keep the DATABASE_URL already in .env.local when it works: every
  // install set up before ARI had its own role, or by hand, keeps the
  // database it has. One the installer can't read can't be checked either,
  // so it is kept as it is.
  const existing = remoteHost ? null : configured;
  if (existing?.unreadable) {
    console.log(`  ${SYM_DASH} Keeping the DATABASE_URL already set in .env.local`);
    console.log(`  ${dim('It refers to other variables, which only ARI fills in, so the installer could not')}`);
    console.log(`  ${dim('check it or set up its tables. ARI sets them up when it starts.')}`);
    result.dbUnchecked = true;
    writeEnv(null);
    return result;
  }
  const keepUrl = existing !== null && await canConnect(targetDir, existing.url);
  let dbUrl = null;
  if (keepUrl) {
    console.log(`  ${SYM_CHECK} Using the database already set in .env.local`);
    dbUrl = existing.url;
  } else if (PLATFORM === 'darwin') {
    const database = await createMacDatabase();
    if (database) dbUrl = `postgresql://localhost:5432/${database}`;
  } else {
    dbUrl = await setUpAriDatabase(targetDir, isWin);
  }
  if (!dbUrl) {
    writeEnv(null);
    return result;
  }
  result.dbCreated = true;
  result.dbName = databaseNameOf(dbUrl);
  await initializeSchema(targetDir, dbUrl, result);
  // A kept URL stays exactly as written: requoted, it could read differently
  // to the ./ari of 2.2.0 and earlier, which takes `\$` and backticks as written.
  writeEnv(keepUrl ? null : dbUrl);
  return result;
}

// The database a DATABASE_URL names; null when it can't be read.
function databaseNameOf(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.slice(1)) || null;
  } catch {
    return null;
  }
}

const MAC_DATABASE_NAMES = 99;

// macOS: the database this install gets. "ari", unless it holds anything:
// that is another install's data, or another app's. setup.sql is not run
// over it, and two installs can't share one database, each with its own
// BETTER_AUTH_SECRET. Then the first of "ari_2", "ari_3", … that is new or
// empty. `objectCount(name)` is null when there is no such database. Null
// when every name is taken.
function pickMacDatabase(objectCount) {
  for (let n = 1; n <= MAC_DATABASE_NAMES; n++) {
    const name = n === 1 ? ARI_DB_NAME : `${ARI_DB_NAME}_${n}`;
    const count = objectCount(name);
    if (count === null) return { name, action: 'create' };
    if (count === 0) return { name, action: 'use' };
  }
  return null;
}

// macOS: Homebrew's PostgreSQL makes the user's own account its superuser, so
// psql and createdb run as that account. Returns the name of the database
// this install uses, or null after saying why there is none.
async function createMacDatabase() {
  const admin = { self: true };
  const spinner = new Spinner();
  spinner.start('Creating database…');
  try {
    const existing = new Set(adminSql(admin,
      `SELECT datname FROM pg_database WHERE datname ~ '^${ARI_DB_NAME}(_[0-9]+)?$';`,
    ).split('\n'));
    const pick = pickMacDatabase((name) => {
      if (!existing.has(name)) return null;
      // One that can't be looked into counts as taken.
      try { return databaseObjectCount(admin, name); } catch { return Infinity; }
    });
    if (!pick) {
      spinner.error(`Databases "${ARI_DB_NAME}" to "${ARI_DB_NAME}_${MAC_DATABASE_NAMES}" all hold data`);
      console.log(`  ${dim('Set DATABASE_URL in .env.local to a database of your choice.')}`);
      return null;
    }
    if (pick.action === 'create') await runAsync(`createdb ${pick.name}`);
    spinner.success(`Database "${pick.name}" ${pick.action === 'create' ? 'created' : 'ready'}`);
    if (pick.name !== ARI_DB_NAME) {
      console.log(`  ${dim(`Database "${ARI_DB_NAME}" already holds data, likely another ARI install's, which the`)}`);
      console.log(`  ${dim(`installer leaves as it is. This install uses "${pick.name}".`)}`);
    }
    return pick.name;
  } catch (e) {
    spinner.error('Could not set up a database for ARI');
    console.log(`  ${dim(e.message.split('\n').slice(0, 3).map(l => l.trim()).filter(Boolean).join('\n  '))}`);
    // Homebrew's postgresql@17 data dir is shared across all macOS user accounts,
    // but only the OS user that first ran `brew install` exists as a PG role.
    // A second macOS account hits "role <username> does not exist" here.
    if (/role .* does not exist/i.test(e.message)) {
      const me = process.env.USER || '<your-username>';
      console.log('');
      console.log(`  ${yellow('Your macOS account has no PostgreSQL role.')}`);
      console.log(`  ${dim('The Homebrew Postgres cluster was initialized by a different macOS user,')}`);
      console.log(`  ${dim('so role "' + me + '" does not exist in it.')}`);
      console.log('');
      console.log(`  ${dim('Easiest fix: re-run this installer and pick "Local Supabase" or "Supabase Cloud" instead.')}`);
      console.log(`  ${dim('Or, from the original macOS account that installed Postgres, run:  createuser -s ' + me)}`);
    }
    console.log(`  ${dim('Try manually: createdb ari')}`);
    return null;
  }
}

async function setupLocalSupabase(targetDir) {
  console.log('');
  hr();
  console.log(`  ${blue('Local Supabase Setup')}`);
  hr();

  // supabase.exe was downloaded into %LOCALAPPDATA%\ARI\bin earlier in the
  // installer flow, but the user's PATH never picked it up. Make sure this
  // process can resolve `supabase` for the run/spawn calls below.
  ensureWindowsAriBinPath();

  const result = {
    supabaseStarted: false,
    envGenerated: false,
    schemaInitialized: false,
  };

  // Check Docker
  const docker = detectDocker();
  if (!docker.running) {
    const dockerReady = await waitForDocker(docker);
    if (!dockerReady) {
      console.log(`  ${SYM_DASH} Skipping local Supabase setup`);
      console.log(`  ${dim('You can set up Supabase Cloud manually or run ./ari start later.')}`);
      return result;
    }
  } else {
    console.log(`  ${SYM_CHECK} Docker is running`);
  }

  // Ask user
  const shouldSetup = await askYesNo('Set up local Supabase database?', true);
  if (!shouldSetup) {
    console.log(`  ${SYM_DASH} Skipped local Supabase setup`);
    return result;
  }

  // Start Supabase
  const spinner = new Spinner();
  // run() already swallows stderr via stdio:pipe; check the captured stdout for "API URL".
  const supabaseStatusOut = run('supabase status', { cwd: targetDir }) || '';
  const alreadyRunning = supabaseStatusOut.includes('API URL');

  if (alreadyRunning) {
    console.log(`  ${SYM_CHECK} Supabase is already running`);
    result.supabaseStarted = true;
  } else {
    console.log('');
    console.log(`  ${dim('Starting Supabase (first run downloads images — this may take a few minutes)…')}`);
    console.log('');
    try {
      await spawnAsync('supabase start', [], { stdio: 'inherit', cwd: targetDir, shell: true });
      console.log('');
      console.log(`  ${SYM_CHECK} Supabase started`);
      result.supabaseStarted = true;
    } catch (err) {
      console.log('');
      console.log(`  ${SYM_CROSS} ${red('Failed to start Supabase')}`);
      console.log(`  ${dim(err.message)}`);
      console.log(`  ${dim('You can try running: cd ' + shortenPath(targetDir) + ' && supabase start')}`);
      return result;
    }
  }

  // Parse env and generate .env.supabase.local
  spinner.start('Generating .env.supabase.local…');
  const supabaseVars = parseSupabaseEnv(targetDir);
  if (!supabaseVars || !supabaseVars.DB_URL) {
    spinner.error('Failed to read Supabase status');
    return result;
  }

  const envResult = generateEnvFile(targetDir, supabaseVars);
  spinner.success('.env.supabase.local generated');
  result.envGenerated = true;

  // Run setup.sql
  spinner.start('Initializing database schema…');
  try {
    const ok = await runSetupSql(targetDir, envResult.databaseUrl);
    if (ok) {
      spinner.success('Database schema initialized');
      result.schemaInitialized = true;
    } else {
      spinner.error('setup.sql not found');
    }
  } catch (err) {
    spinner.error('Failed to initialize database schema');
    console.log(`  ${dim(err.message.split('\n').slice(0, 3).join('\n  '))}`);
    console.log('');
    console.log(`  ${dim('You can run lib/db/setup.sql manually in your SQL client.')}`);
    console.log(`  ${dim('For local Supabase: open Studio at')} ${DIM_BLUE}http://127.0.0.1:54323${RESET}`);
    console.log(`  ${dim('For local Postgres: pgweb, psql, or any other SQL client.')}`);
  }

  return result;
}

// ── Verification Tests ──────────────────────────────────────────────────────

// The verification line for ARI's dependencies: what `pnpm install` reported,
// not whether node_modules exists, which a failed install can leave behind.
function dependenciesCheck(ariResult) {
  const ok = !!ariResult?.depsInstalled;
  return { name: 'Dependencies', ok, detail: ok ? 'installed' : 'not installed' };
}

function runVerification(ariResult, supabaseResult, dbMode) {
  // Make sure detect() calls below see binaries that were just installed in this
  // same Node process (winget mutates Machine PATH but not process.env.PATH).
  refreshWindowsPath();
  ensureWindowsPostgresPath();
  ensureWindowsAriBinPath();

  console.log('');
  hr();
  console.log(`  ${blue('Verification Tests')}`);
  hr();
  console.log('');

  const checks = [];

  // Package manager (platform-specific)
  if (PLATFORM === 'darwin') {
    const brew = detectBrew();
    checks.push({
      name: 'Homebrew',
      ok: brew.installed,
      detail: brew.installed ? `v${brew.version}` : 'not found',
    });
  } else if (PLATFORM === 'linux') {
    const hasPkgMgr = !!run(`command -v ${PKG_MGR}`);
    checks.push({
      name: `Package manager (${PKG_MGR})`,
      ok: hasPkgMgr,
      detail: hasPkgMgr ? 'available' : 'not found',
    });
  } else if (PLATFORM === 'win32') {
    const hasWinget = !!run('winget --version');
    checks.push({
      name: 'winget',
      ok: hasWinget,
      detail: hasWinget ? 'available' : 'not found',
    });
  }

  // Git
  const git = detectGit();
  checks.push({
    name: 'Git',
    ok: git.installed,
    detail: git.installed ? `v${git.version}` : 'not found',
  });

  // GitHub CLI
  const gh = detectGhCli();
  checks.push({
    name: 'GitHub CLI',
    ok: gh.installed,
    detail: gh.installed ? `v${gh.version}` : 'not found',
  });

  // Node.js
  const node = detectNode();
  checks.push({
    name: 'Node.js',
    ok: node.sufficient,
    detail: node.installed
      ? `v${node.version}${node.sufficient ? ` ${dim(`(≥ ${MIN_NODE_VERSION} ✔)`)}` : ` ${red(`(< ${MIN_NODE_VERSION})`)}`}`
      : 'not found',
  });

  // pnpm
  const pnpm = detectPnpm();
  checks.push({
    name: 'pnpm',
    ok: pnpm.installed,
    detail: pnpm.installed ? `v${pnpm.version}` : 'not found',
  });

  // Vercel CLI
  const vercel = detectVercelCli();
  checks.push({
    name: 'Vercel CLI',
    ok: true, // optional, always "ok"
    detail: vercel.installed ? `v${vercel.version}` : 'skipped',
    optional: true,
  });

  // Supabase CLI
  const supabase = detectSupabaseCli();
  checks.push({
    name: 'Supabase CLI',
    // Only Local Supabase uses it.
    ok: supabase.installed || dbMode !== 'supabaselocal',
    detail: supabase.installed ? `v${supabase.version}` : dbMode === 'supabaselocal' ? 'not found' : 'not needed',
  });

  // PostgreSQL Client
  const psql = detectPsql();
  checks.push({
    name: 'PostgreSQL Client',
    ok: true, // optional, always "ok"
    detail: psql.installed ? `v${psql.version}` : 'skipped',
    optional: true,
  });

  // Cloudflare Tunnel (cloudflared) — powers `./ari start --tunnel`
  const cloudflared = detectCloudflared();
  checks.push({
    name: 'Cloudflare Tunnel',
    ok: true, // optional, always "ok"
    detail: cloudflared.installed ? `v${cloudflared.version}` : 'skipped',
    optional: true,
  });

  // ARI cloned
  const ariCloned = ariResult && ariResult.cloned && ariResult.dir;
  checks.push({
    name: 'ARI cloned',
    ok: !!ariCloned,
    detail: ariCloned ? shortenPath(ariResult.dir) : 'not cloned',
  });

  checks.push(dependenciesCheck(ariResult));

  // Docker
  const docker = detectDocker();
  checks.push({
    name: 'Docker',
    ok: true, // optional
    detail: docker.running ? `running (v${docker.version || '?'})` : docker.installed ? 'installed but not running' : 'not installed',
    optional: true,
  });

  // Database setup results
  if (supabaseResult) {
    // Supabase local mode
    if (supabaseResult.supabaseStarted !== undefined) {
      checks.push({
        name: 'Supabase Local',
        ok: true,
        detail: supabaseResult.supabaseStarted ? 'running' : 'not started',
        optional: true,
      });
      checks.push({
        name: '.env.supabase.local',
        ok: true,
        detail: supabaseResult.envGenerated ? 'generated' : 'not generated',
        optional: true,
      });
    }

    // PostgreSQL local mode
    if (supabaseResult.pgReady !== undefined) {
      checks.push({
        name: 'PostgreSQL',
        ok: supabaseResult.pgReady,
        detail: supabaseResult.pgReady ? 'running' : 'not reachable',
      });
      if (supabaseResult.dbUnchecked) {
        checks.push({ name: 'Database', ok: false, optional: true, detail: 'kept from .env.local, not checked' });
      } else {
        checks.push({
          name: supabaseResult.dbName ? `Database "${supabaseResult.dbName}"` : 'Database',
          ok: supabaseResult.dbCreated,
          detail: supabaseResult.dbCreated ? 'ready' : 'not set up',
        });
      }
    }

    if (supabaseResult.schemaInitialized !== undefined && !supabaseResult.dbUnchecked) {
      checks.push({
        name: 'Database Schema',
        ok: supabaseResult.schemaInitialized,
        detail: supabaseResult.schemaInitialized ? 'initialized' : 'not initialized',
      });
    }

    const ariLauncherExists = ariResult && ariResult.dir && fs.existsSync(path.join(ariResult.dir, 'ari'));
    checks.push({
      name: 'ARI CLI',
      ok: !!ariLauncherExists,
      detail: ariLauncherExists ? './ari ready' : 'not found',
    });
  }

  // Print results
  const nameWidth = Math.max(...checks.map((c) => c.name.length));
  let passed = 0;
  let total = 0;

  for (const check of checks) {
    const sym = check.ok ? SYM_CHECK : (check.optional && !check.ok ? SYM_DASH : SYM_CROSS);
    const dots = '.'.repeat(nameWidth - check.name.length + 3);
    console.log(`    ${sym} ${check.name} ${dim(dots)} ${check.detail}`);
    if (!check.optional) {
      total++;
      if (check.ok) passed++;
    } else {
      total++;
      passed++; // optional always passes
    }
  }

  console.log('');
  if (passed === total) {
    console.log(`    ${green(`${passed}/${total} checks passed`)}`);
  } else {
    console.log(`    ${yellow(`${passed}/${total} checks passed`)}`);
    console.log('');
    console.log(`  ${SYM_WARN} Some checks failed. You may need to install missing tools manually.`);
    console.log(`  ${dim('See: https://github.com/ARIsoftware/ARI#readme')}`);
  }

  return { passed, total };
}

function shortenPath(p) {
  const home = os.homedir();
  if (p.startsWith(home)) {
    return '~' + p.slice(home.length);
  }
  return p;
}

// ── Completion Screen ───────────────────────────────────────────────────────

// Say why the install cannot go on, when it cannot. Returns whether it did.
function reportFatal(ariResult) {
  if (!ariResult || !ariResult.fatal) return false;
  const [headline, ...details] = ariResult.fatal;
  console.log('');
  console.log(`  ${SYM_CROSS} ${red(headline)}`);
  for (const line of details) console.log(`  ${dim(line)}`);
  console.log('');
  return true;
}

// The end of the install: the closing screen, the note that tells the shell
// wrapper which folder to move into, and the exit code. The wrappers only move
// into the folder when there is one worth moving into.
function concludeInstall(ariResult, dbResult, { dirFile = process.env.ARI_INSTALL_DIR_FILE } = {}) {
  showCompletion(ariResult, dbResult);

  const outcome = installOutcome(ariResult);
  if (dirFile && outcome !== 'not-installed') {
    try { fs.writeFileSync(dirFile, ariResult.dir); } catch (e) { /* best-effort */ }
  }
  return outcome === 'complete' ? 0 : 1;
}

// Did the install produce a working copy of ARI? Decides the closing screen
// and the exit code, so a failed download is never reported as a success.
function installOutcome(ariResult) {
  if (!ariResult || !ariResult.cloned || !ariResult.dir) return 'not-installed';
  return ariResult.depsInstalled ? 'complete' : 'dependencies-missing';
}

function showCompletion(ariResult, supabaseResult) {
  const outcome = installOutcome(ariResult);
  console.log('');
  drawBox([
    '',
    outcome === 'complete' ? green('Installation Complete!') : yellow('Installation Not Finished'),
    '',
  ]);
  console.log('');
  if (outcome === 'not-installed') {
    console.log(`  ${SYM_WARN} ${yellow('The tools were set up, but ARI itself was not downloaded.')}`);
    console.log('');
  } else if (outcome === 'dependencies-missing') {
    console.log(`  ${SYM_WARN} ${yellow('ARI was downloaded, but its dependencies were not installed.')}`);
    console.log(`  ${dim(`Run this first:  cd "${ariResult.dir}" && pnpm install`)}`);
    console.log('');
  }

  const ariStart = PLATFORM === 'win32' ? '.\\ari.cmd start' : './ari start';
  const ariStartVerbose = PLATFORM === 'win32' ? '.\\ari.cmd start --verbose' : './ari start --verbose';
  const ariStop = PLATFORM === 'win32' ? '.\\ari.cmd stop' : './ari stop';

  if (outcome !== 'not-installed') {
    console.log(`  To start ARI, navigate to the directory where you installed ARI and run:`);
    console.log('');
    console.log(`    ${DIM_BLUE}${ariStart}${RESET}`);
    console.log('');
    console.log(`  Or if you prefer to see full server logs, run it in verbose mode:`);
    console.log('');
    console.log(`    ${DIM_BLUE}${ariStartVerbose}${RESET}`);
    console.log('');
    console.log(`  Then open ${blue('http://localhost:3000')}`);
    console.log('');
    console.log(`  To stop ARI, press Ctrl+C and run:`);
    console.log('');
    console.log(`    ${DIM_BLUE}${ariStop}${RESET}`);
    if (detectCloudflared().installed) {
      const ariTunnel = PLATFORM === 'win32' ? '.\\ari.cmd start --tunnel' : './ari start --tunnel';
      console.log('');
      console.log(`  To share your ARI over the internet on a temporary public URL (after you've signed in once):`);
      console.log('');
      console.log(`    ${DIM_BLUE}${ariTunnel}${RESET}`);
    }

  } else {
    console.log(`  Clone ARI manually and run:`);
    console.log('');
    console.log(`    ${DIM_BLUE}${manualCloneCommand(ARI_BRANCH, ARI_REPO_URL)}${RESET}`);
    console.log(`    ${DIM_BLUE}cd ARI${RESET}`);
    console.log(`    ${DIM_BLUE}pnpm install${RESET}`);
    console.log(`    ${DIM_BLUE}${ariStart}${RESET}`);
  }

  console.log('');
  if (supabaseResult && supabaseResult.supabaseStarted) {
    console.log(`  ${dim('Supabase Studio:')} ${blue('http://127.0.0.1:54323')}`);
  }
  console.log(`  ${dim('Need help? hello@ari.software')}`);
  console.log('');
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
  // Platform check
  if (!['darwin', 'linux', 'win32'].includes(PLATFORM)) {
    console.log(`\n  ${SYM_CROSS} ${red(`Unsupported platform: ${PLATFORM}`)}`);
    console.log(`  See the README for setup instructions: https://github.com/ARIsoftware/ARI#readme\n`);
    process.exit(1);
  }

  // Non-interactive terminal check
  if (!process.stdin.isTTY) {
    console.log(`\n  ${SYM_CROSS} ${red('This installer requires an interactive terminal.')}`);
    console.log(`  Run it directly in your terminal (not piped).\n`);
    process.exit(1);
  }

  // SIGINT handler
  process.on('SIGINT', () => {
    process.stdout.write(SHOW_CURSOR);
    console.log(`\n\n  ${dim('Installation cancelled.')}\n`);
    process.exit(0);
  });

  // install.sh (bash, used on macOS + Linux) prints the logo and welcome text
  // before invoking node, so skip it here to avoid double-printing. install.ps1
  // does not, so on Windows we print it here.
  const parentPrintedWelcome = process.env.ARI_PLATFORM === 'darwin' || process.env.ARI_PLATFORM === 'linux';
  if (!parentPrintedWelcome) {
    showWelcome();
    await pressEnter('Ready to start? Press ENTER');
  }

  // install.sh and install.ps1 upgrade an old Node.js before this runs. One
  // that is still old (nvm, mise or fnm first on PATH, or an older launcher)
  // is the user's to change: nothing after this would work.
  const node = detectNode();
  if (node.installed && !node.sufficient) {
    reportFatal({ fatal: oldNodeMessage(node.version) });
    process.exit(1);
  }

  // Install tools
  const toolResults = await installTools();

  // Clone & setup
  const ariResult = await cloneAndSetup();

  // A failure that must not be reported as a finished install: stop here, with
  // a failing exit code, before the verification and "complete" screens.
  if (reportFatal(ariResult)) {
    process.stdout.write(SHOW_CURSOR);
    process.exit(1);
  }

  // Database mode selection and setup (only if clone succeeded and deps installed)
  let dbResult = null;
  let dbMode = 'postgres';
  if (ariResult && ariResult.cloned && ariResult.depsInstalled) {
    dbMode = await chooseDatabaseMode();

    if (dbMode === 'postgres') {
      dbResult = await setupLocalPostgres(ariResult.dir);
    } else if (dbMode === 'supabaselocal') {
      dbResult = await setupLocalSupabase(ariResult.dir);
      writeInstallerEnvFile(ariResult.dir, { dbMode: 'supabaselocal' });
      console.log(`  ${SYM_CHECK} .env.local generated`);
    } else {
      // supabasecloud — user configures on /welcome
      writeInstallerEnvFile(ariResult.dir, { dbMode: 'supabasecloud' });
      console.log(`  ${SYM_CHECK} .env.local generated ${dim('(configure Supabase on /welcome)')}`);
      dbResult = {};
    }
  }

  // Verification
  runVerification(ariResult, dbResult, dbMode);

  const exitCode = concludeInstall(ariResult, dbResult);
  process.stdout.write(SHOW_CURSOR);
  process.exit(exitCode);
}

// Exported for the tests, which import this file with ARI_INSTALLER_IMPORT_ONLY=1
// so that it defines everything and runs nothing. Anything else runs the installer.
export {
  TOOLS,
  adminSql,
  ariDatabaseUrl,
  ariPasswordFromEnv,
  ariSetupSql,
  canWriteNpmPrefix,
  chooseDatabaseMode,
  cloneAndSetup,
  concludeInstall,
  decideDatabaseAction,
  detectClaudeCode,
  dependenciesCheck,
  existingDatabaseUrl,
  formatEnvValue,
  getInstallCmd,
  installDependencies,
  installOutcome,
  installSupabaseCliLinux,
  isAriCheckout,
  isUnsafeInstallPath,
  findLinuxPostgresServer,
  parseMacPostgresFormulas,
  remoteDatabaseHost,
  supabaseLinuxAsset,
  detectNode,
  detectPostgresServer,
  detectSupabaseCli,
  installPrompt,
  isLocalDatabaseUrl,
  isUnsafeInstallPath,
  isPathInUse,
  isYes,
  manualCloneCommand,
  pacmanUpgradeCmd,
  parseAriDatabaseState,
  parseDatabaseChoice,
  parseWindowsPostgresServices,
  pickMacDatabase,
  pickWindowsPostgres,
  pinToRelease,
  planAriRole,
  printWindowsAuthRecovery,
  readAriDatabaseState,
  readEnvValue,
  reportFatal,
  scramVerifier,
  setupLocalPostgres,
  showNewPostgresPassword,
  upsertEnvVars,
  writeInstallerEnvFile,
};

if (process.env.ARI_INSTALLER_IMPORT_ONLY !== '1') {
  main().catch((err) => {
    process.stdout.write(SHOW_CURSOR);
    console.error(`\n  ${SYM_CROSS} ${red('Unexpected error:')}`);
    console.error(`  ${dim(err.message)}\n`);
    process.exit(1);
  });
}
