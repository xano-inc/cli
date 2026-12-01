import {Command, Flags, ux} from '@oclif/core'
import * as yaml from 'js-yaml'
import * as fs from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'
import {Agent, type Dispatcher} from 'undici'

import {checkForUpdate} from './update-check.js'
import {
  applyLocalOverrides,
  findLocalProfilePath,
  formatLocalProfileBanner,
  type LocalProfileConfig,
  parseLocalProfile,
  resolveProfileSelection,
} from './utils/local-config.js'
import {auditPlanRequiredMessage} from './utils/table-audit.js'

export interface ProfileConfig {
  access_token: string
  account_origin?: string
  branch?: string
  insecure?: boolean
  instance_origin: string
  workspace?: string
}

export interface CredentialsFile {
  default?: string
  profiles: {
    [key: string]: ProfileConfig
  }
}

export function buildUserAgent(version: string): string {
  return `xano-cli/${version} (${process.platform}; ${process.arch}) node/${process.version}`
}

/**
 * Default per-request timeout for Metadata API calls, in milliseconds (15 min).
 *
 * Node's built-in fetch (undici) defaults to a 300s `headersTimeout` and throws
 * UND_ERR_HEADERS_TIMEOUT when a slow endpoint (e.g. a large multidoc push) takes
 * longer than that to produce response headers — even when the server, ingress
 * (3600s), and load balancer would happily wait. We replace that hidden 300s
 * ceiling with a single, generous bound applied to every request. Override with
 * the XANO_CLI_REQUEST_TIMEOUT_MS env var; set it to 0 to disable the timeout.
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 15 * 60 * 1000

function resolveRequestTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.XANO_CLI_REQUEST_TIMEOUT_MS
  if (raw === undefined || raw === '') return DEFAULT_REQUEST_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_REQUEST_TIMEOUT_MS
  return parsed
}

/**
 * Whether the built-in `fetch` on this runtime accepts a dispatcher built from
 * our bundled userland `undici`. Node <= 24 accepts it; Node 26 rejects a
 * foreign dispatcher with UND_ERR_INVALID_ARG, which `fetch` surfaces only as
 * the generic "fetch failed" — breaking *every* command (DEV-7773).
 *
 * Starts optimistic (`true`); flipped to `false` the first time a request fails
 * with UND_ERR_INVALID_ARG (see `verboseFetch`, which then retries without the
 * dispatcher). Once flipped, every later request skips the dispatcher outright.
 */
let dispatcherSupported = true

/**
 * True when `error` is the "foreign dispatcher rejected by built-in fetch"
 * failure (Node 26+). The real code lives on `error.cause.code`.
 */
export function isInvalidDispatcherError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const {cause} = error as {cause?: unknown}
  const code =
    cause && typeof cause === 'object' && 'code' in cause
      ? (cause as {code?: unknown}).code
      : (error as {code?: unknown}).code
  return code === 'UND_ERR_INVALID_ARG'
}

/**
 * Lazily-built undici dispatcher whose header/body inactivity timeouts match our
 * request timeout, so undici's internal 300s default never fires first. Built
 * once and reused across requests. `timeout === 0` means "no bound".
 *
 * Returns `undefined` when this runtime has been found to reject a foreign
 * dispatcher (Node 26+, DEV-7773). Dropping the dispatcher does NOT regress the
 * large-push timeout: the per-request `AbortSignal.timeout(timeoutMs)` in
 * `verboseFetch` already bounds the whole request (headers included) to the same
 * 15-min ceiling the dispatcher enforced, so undici's hidden 300s
 * `headersTimeout` is subsumed by it.
 */
let sharedDispatcher: Dispatcher | undefined
function getRequestDispatcher(timeoutMs: number): Dispatcher | undefined {
  if (!dispatcherSupported) return undefined

  if (timeoutMs === 0) {
    sharedDispatcher ??= new Agent({bodyTimeout: 0, headersTimeout: 0})
    return sharedDispatcher
  }

  sharedDispatcher ??= new Agent({bodyTimeout: timeoutMs, headersTimeout: timeoutMs})
  return sharedDispatcher
}

export interface SandboxTenant {
  created_at?: string
  description?: string
  display?: string
  ephemeral?: boolean
  id: number
  name: string
  sandbox_expires_at?: number | string
  state?: string
  xano_domain?: string
}

/**
 * Resolve the credentials file path from flag, env var, or default.
 * Checks (in order): explicit configPath arg, XANO_CONFIG env var, ~/.xano/credentials.yaml
 */
export function resolveCredentialsPath(configPath?: string): string {
  const explicit = configPath || process.env.XANO_CONFIG
  if (explicit) {
    return path.resolve(explicit)
  }

  return path.join(os.homedir(), '.xano', 'credentials.yaml')
}

/**
 * Detect whether an explicit profile was requested via -p/--profile or the
 * XANO_PROFILE env var. Used at init() time, before flags are parsed, to decide
 * whether the project-local profile.yaml should be ignored (explicit wins).
 */
export function argvHasProfileFlag(argv: string[], env: NodeJS.ProcessEnv): boolean {
  // XANO_PROFILE is checked directly (not via oclif's flag env binding) because
  // this runs in init(), before flags are parsed and available on the command.
  if (env.XANO_PROFILE) {
    return true
  }

  // Scan the raw argv so we catch any token form the user might type
  // (`-p prod`, `--profile prod`, `--profile=prod`, `-p=prod`) regardless of
  // how oclif ultimately parses it.
  for (const arg of argv) {
    if (arg === '-p' || arg === '--profile' || arg.startsWith('--profile=') || arg.startsWith('-p=')) {
      return true
    }
  }

  return false
}

export default abstract class BaseCommand extends Command {
  static baseFlags = {
    config: Flags.string({
      char: 'c',
      description: 'Path to credentials file (default: ~/.xano/credentials.yaml)',
      env: 'XANO_CONFIG',
      required: false,
    }),
    profile: Flags.string({
      char: 'p',
      description: 'Profile to use (uses default profile if not specified)',
      env: 'XANO_PROFILE',
      required: false,
    }),
    verbose: Flags.boolean({
      char: 'v',
      default: false,
      description: 'Show detailed request/response information',
      env: 'XANO_VERBOSE',
      required: false,
    }),
  }
  // Override the flags property to include baseFlags
  static flags = BaseCommand.baseFlags
// Resolved project-local profile.yaml, set once in init() before run().
  // Null when none was found or when an explicit -p/XANO_PROFILE overrides it.
  protected localProfile: null | {config: LocalProfileConfig; path: string} = null
  protected updateNotice: null | string = null

  /**
   * Apply insecure TLS mode if the active profile has insecure: true.
   * Sets NODE_TLS_REJECT_UNAUTHORIZED=0 so all fetch() calls skip cert verification.
   */
  protected applyInsecureFromProfile(): void {
    try {
      const profileName =
        (this as any).flags?.profile || this.localProfile?.config.profile || this.getDefaultProfile()
      const credentials = this.loadCredentialsFile()
      if (!credentials) return

      const profile = credentials.profiles[profileName]
      if (profile?.insecure) {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
        this.warn('TLS certificate verification is disabled for this profile (insecure mode)')
      }
    } catch {
      // Don't fail the command if we can't read the profile for insecure check
    }
  }

  /**
   * Report a failure as exit 1 for commands that reserve exit 2 for findings: operational errors,
   * flag errors and oclif's own default exit 2 all become 1, and under `-o json` the failure is also
   * written to stdout as `{"error": {"exit": 1, "message"}}`. A deliberate exit 0 passes through.
   */
  protected async catchAsOperational(error: Error & {oclif?: {exit?: number}}): Promise<void> {
    if (error.oclif?.exit === 0) return super.catch(error)
    if (this.isJsonOutput()) this.log(JSON.stringify({error: {exit: 1, message: error.message}}, null, 2))
    this.error(error, {exit: 1})
  }

  async finally(_: Error | undefined): Promise<void> {
    if (this.updateNotice && !this.isJsonOutput()) {
      this.log(this.updateNotice)
    }

    await super.finally(_)
  }

  /**
   * Get the resolved credentials file path, respecting --config flag and XANO_CONFIG env var.
   * Reads -c/--config from process.argv directly because oclif doesn't set this.flags
   * from parsed results — the static flags property is the flag definition, not parsed values.
   */
  protected getCredentialsPath(): string {
    const args = process.argv
    for (let i = 0; i < args.length; i++) {
      if ((args[i] === '--config' || args[i] === '-c') && args[i + 1]) return resolveCredentialsPath(args[i + 1])
      if (args[i]?.startsWith('--config=')) return resolveCredentialsPath(args[i].slice('--config='.length))
    }

    return resolveCredentialsPath()
  }

  // Helper method to get the default profile from credentials file
  protected getDefaultProfile(): string {
    try {
      const credentials = this.loadCredentialsFile()
      if (credentials?.default) {
        return credentials.default
      }

      return 'default'
    } catch {
      return 'default'
    }
  }

  /**
   * Get or create the singleton sandbox environment for the authenticated user.
   * Returns the sandbox object (existing or newly created).
   */
  protected async getOrCreateSandbox(profile: ProfileConfig, verbose: boolean): Promise<SandboxTenant> {
    const apiUrl = `${profile.instance_origin}/api:meta/sandbox/me`

    const response = await this.verboseFetch(
      apiUrl,
      {
        headers: {
          accept: 'application/json',
          Authorization: `Bearer ${profile.access_token}`,
        },
        method: 'GET',
      },
      verbose,
      profile.access_token,
    )

    if (!response.ok) {
      const message = await this.parseApiError(response, 'Failed to get sandbox environment')
      this.error(message)
    }

    return (await response.json()) as SandboxTenant
  }

  // Helper method to get the profile flag value
  protected getProfile(): string | undefined {
    return (this as any).flags?.profile
  }

  async init(): Promise<void> {
    await super.init()
    this.localProfile = this.loadLocalProfile()
    this.applyInsecureFromProfile()
    this.maybePrintLocalProfileBanner()

    const forceUpdateCheck = process.env.XANO_FORCE_UPDATE_CHECK === '1'
    this.updateNotice = checkForUpdate(this.config.version, forceUpdateCheck)
  }

  /** Raw-argv check: the parsed flags are not available yet when the banner prints. */
  protected isJsonOutput(): boolean {
    const args = this.argv
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--output' && args[i + 1] === 'json') return true
      if (args[i] === '-o' && args[i + 1] === 'json') return true
      if (args[i] === '--output=json' || args[i] === '-o=json') return true
    }

    return false
  }

  protected loadCredentialsFile(): CredentialsFile | null {
    const credentialsPath = this.getCredentialsPath()

    if (!fs.existsSync(credentialsPath)) {
      return null
    }

    const fileContent = fs.readFileSync(credentialsPath, 'utf8')
    const parsed = yaml.load(fileContent) as CredentialsFile

    if (parsed && typeof parsed === 'object' && 'profiles' in parsed) {
      return parsed
    }

    return null
  }

  /**
   * Poll a static-host build until it reaches a terminal status (ok | error),
   * showing a live, ticking spinner with the current stage and elapsed time —
   * mirroring the UI's build progress for async (package.json) builds, which
   * keep running after the upload returns.
   *
   * On a TTY it renders an animated spinner via ux.action; when quiet (JSON
   * output) or non-interactive it falls back to plain one-line status updates.
   *
   * Returns the final status. Resolves to the last-seen status on timeout.
   */
  protected async logStaticHostUrls(opts: {
    profile: ProfileConfig
    staticHost: string
    tenantName?: string
    verbose: boolean
    workspaceId: string
  }): Promise<void> {
    const {profile, staticHost, tenantName, verbose, workspaceId} = opts
    // When a tenant is scoped, target the tenant's static hosting; otherwise the
    // workspace-level static host (default, unchanged behavior).
    const scope = tenantName ? `/tenant/${tenantName}` : ''
    const url = `${profile.instance_origin}/api:meta/workspace/${workspaceId}${scope}/static_host/${staticHost}`

    try {
      const response = await this.verboseFetch(
        url,
        {
          headers: {accept: 'application/json', Authorization: `Bearer ${profile.access_token}`},
          method: 'GET',
        },
        verbose,
        profile.access_token,
      )

      if (!response.ok) return

      const host = (await response.json()) as {dev?: {custom_url?: string; default_url?: string}; prod?: {custom_url?: string; default_url?: string}}
      if (host.dev?.default_url) this.log(`Dev URL: ${host.dev.default_url}`)
      if (host.dev?.custom_url) this.log(`Dev Custom URL: ${host.dev.custom_url}`)
      if (host.prod?.default_url) this.log(`Prod URL: ${host.prod.default_url}`)
      if (host.prod?.custom_url) this.log(`Prod Custom URL: ${host.prod.custom_url}`)
    } catch {
      // Non-fatal — the build succeeded, we just can't show the URL.
    }
  }

  /**
   * Parse an API error response and return a clean error message.
   * Extracts the message from JSON responses and adds context for common errors.
   */
  protected async parseApiError(response: Response, fallbackPrefix: string): Promise<string> {
    const errorText = await response.text()
    let message = `${fallbackPrefix} (${response.status})`

    try {
      const errorJson = JSON.parse(errorText)
      if (errorJson.message) {
        message = errorJson.message
      }

      // turning on table audit on a plan without Content Record Audit (403, payload.code audit_plan_required)
      message = auditPlanRequiredMessage(errorJson) ?? message
    } catch {
      if (errorText) {
        message += `\n${errorText}`
      }
    }

    // Provide guidance when sandbox access is denied (free plan restriction)
    if (response.status === 500 && message === 'Access Denied.') {
      message = 'Sandbox is not available on the Free plan. Upgrade your plan to use sandbox features.'
    }

    return message
  }

  /**
   * Resolve the profile from flags and any project-local profile.yaml,
   * validating instance_origin and access_token exist.
   * Precedence: -p/XANO_PROFILE > profile.yaml > credentials default.
   */
  protected resolveProfile(flags: {profile?: string}): {profile: ProfileConfig; profileName: string} {
    const credentials = this.loadCredentialsFile()
    const {applyLocal, profileName} = resolveProfileSelection({
      defaultProfile: this.getDefaultProfile(),
      explicitProfile: flags.profile,
      hasLocal: Boolean(this.localProfile),
      localProfileName: this.localProfile?.config.profile,
    })

    if (!credentials) {
      this.error(
        `Credentials file not found at ${this.getCredentialsPath()}.\n` +
          `Create a profile using 'xano profile create'`,
      )
    }

    if (!(profileName in credentials.profiles)) {
      const available = Object.keys(credentials.profiles).join(', ') || '(none)'
      this.error(`Profile '${profileName}' not found. Available profiles: ${available}`)
    }

    let profile = credentials.profiles[profileName]

    if (applyLocal && this.localProfile) {
      profile = applyLocalOverrides(profile, this.localProfile.config)
    }

    if (!profile.instance_origin) {
      this.error(`Profile '${profileName}' is missing instance_origin`)
    }

    if (!profile.access_token) {
      this.error(`Profile '${profileName}' is missing access_token`)
    }

    return {profile, profileName}
  }

  /**
   * Make an HTTP request with optional verbose logging.
   * Use this for all Metadata API calls to support the --verbose flag.
   */
  protected async verboseFetch(
    url: string,
    options: RequestInit,
    verbose: boolean,
    authToken?: string,
  ): Promise<Response> {
    const method = options.method || 'GET'
    const headers: Record<string, string> = {
      'User-Agent': buildUserAgent(this.config.version),
      ...(options.headers as Record<string, string>),
    }
    const timeoutMs = resolveRequestTimeoutMs()
    // Build the fetch options fresh each attempt: a retry needs a new
    // AbortSignal (the first attempt's may already be aborted/consumed) and,
    // when the dispatcher is the culprit, no dispatcher at all.
    const buildFetchOptions = (withDispatcher: boolean): RequestInit & {dispatcher?: Dispatcher} => ({
      ...options,
      // undici dispatcher: lifts the hidden 300s headers/body timeout to our bound
      ...(withDispatcher ? {dispatcher: getRequestDispatcher(timeoutMs)} : {}),
      headers,
      // belt-and-suspenders hard ceiling that also covers DNS/connect stalls;
      // surfaces as a clean AbortError (see describeNetworkError). 0 = no bound.
      // This alone bounds the whole request, so dropping the dispatcher (Node 26)
      // does not lose the large-push timeout protection.
      ...(timeoutMs > 0 && !options.signal ? {signal: AbortSignal.timeout(timeoutMs)} : {}),
    })
    const contentType = headers['Content-Type'] || 'application/json'
    const logDiagnostic = this.isJsonOutput() ? this.logToStderr.bind(this) : this.log.bind(this)

    if (verbose) {
      logDiagnostic('')
      logDiagnostic('─'.repeat(60))
      logDiagnostic(`→ ${method} ${url}`)
      logDiagnostic(`  Content-Type: ${contentType}`)
      if (authToken) {
        logDiagnostic(`  Authorization: Bearer ${authToken.slice(0, 8)}...${authToken.slice(-4)}`)
      }

      if (options.body) {
        const bodyStr = typeof options.body === 'string' ? options.body : String(options.body)
        const bodyPreview = bodyStr.length > 500 ? bodyStr.slice(0, 500) + '...' : bodyStr
        logDiagnostic(`  Body: ${bodyPreview}`)
      }
    }

    const startTime = Date.now()
    let response: Response
    // Whether THIS attempt sent the dispatcher. Concurrent requests (resolveTarget's
    // Promise.all, the first requests of a workspace push) can all go out before the
    // first rejection flips the flag, so the retry must not read the flag (DEV-10335).
    const sentDispatcher = dispatcherSupported
    try {
      response = await fetch(url, buildFetchOptions(sentDispatcher))
    } catch (error) {
      // Node 26+ rejects our userland-undici dispatcher with UND_ERR_INVALID_ARG,
      // surfaced only as "fetch failed" (DEV-7773). Disable it for the rest of the
      // process and retry once without it; the AbortSignal.timeout ceiling above
      // still bounds the request, so the large-push protection is preserved.
      if (sentDispatcher && isInvalidDispatcherError(error)) {
        dispatcherSupported = false
        if (verbose) {
          logDiagnostic('  (this Node runtime rejected undici dispatcher; retrying without it — see DEV-7773)')
        }

        response = await fetch(url, buildFetchOptions(false))
      } else {
        throw error
      }
    }

    const elapsed = Date.now() - startTime

    if (verbose) {
      logDiagnostic(`← ${response.status} ${response.statusText} (${elapsed}ms)`)
      logDiagnostic('─'.repeat(60))
      logDiagnostic('')
    }

    return response
  }

  protected async waitForBuild(opts: {
    buildId: number | string
    intervalMs?: number
    profile: ProfileConfig
    quiet?: boolean
    staticHost: string
    tenantName?: string
    timeoutMs?: number
    verbose: boolean
    workspaceId: string
  }): Promise<string> {
    const {buildId, profile, quiet, staticHost, tenantName, verbose, workspaceId} = opts
    const intervalMs = opts.intervalMs ?? 2000
    const timeoutMs = opts.timeoutMs ?? 600_000 // 10 min
    const terminal = new Set(['error', 'ok'])
    // When a tenant is scoped, target the tenant's static hosting; otherwise the
    // workspace-level static host (default, unchanged behavior).
    const scope = tenantName ? `/tenant/${tenantName}` : ''
    const url = `${profile.instance_origin}/api:meta/workspace/${workspaceId}${scope}/static_host/${staticHost}/build/${buildId}`

    // Spinner only on an interactive TTY and when not emitting JSON. Verbose mode
    // also disables it (the spinner would interleave with request/response logs).
    const animate = Boolean(process.stdout.isTTY) && !quiet && !verbose
    const start = Date.now()
    const elapsed = (): number => Math.round((Date.now() - start) / 1000)
    let stage = 'pending'
    let ticker: NodeJS.Timeout | undefined

    // Reflect the current stage: live spinner status on a TTY, else a plain line.
    const render = (): void => {
      if (animate) {
        ux.action.status = `${stageLabel(stage)} (${elapsed()}s)`
      } else if (!quiet && !terminal.has(stage)) {
        this.log(`Build status: ${stage}`)
      }
    }

    // Stop the spinner/ticker and emit a final line.
    const conclude = (message: string): void => {
      if (ticker) clearInterval(ticker)
      if (animate) {
        ux.action.stop(message)
      } else if (!quiet) {
        this.log(message)
      }
    }

    if (animate) {
      ux.action.start('Building', stageLabel(stage))
      // Re-render every 120ms so the elapsed counter ticks even between polls.
      ticker = setInterval(render, 120)
    } else if (!quiet) {
      this.log(`Build status: ${stage}`)
    }

    /* eslint-disable no-await-in-loop */
    while (Date.now() - start < timeoutMs) {
      const response = await this.verboseFetch(
        url,
        {
          headers: {accept: 'application/json', Authorization: `Bearer ${profile.access_token}`},
          method: 'GET',
        },
        verbose,
        profile.access_token,
      )

      if (response.ok) {
        const build = (await response.json()) as {status?: string}
        const status = build.status ?? 'pending'
        if (status !== stage) {
          stage = status
          render()
        }

        if (terminal.has(status)) {
          const took = `${elapsed()}s`
          conclude(status === 'ok' ? `done in ${took}` : `failed after ${took}`)
          return status
        }
      }

      await new Promise((resolve) => {
        setTimeout(resolve, intervalMs)
      })
    }
    /* eslint-enable no-await-in-loop */

    conclude(`stopped waiting after ${Math.round(timeoutMs / 1000)}s (last status: ${stage || 'unknown'})`)
    return stage
  }

  /**
   * Find and parse the nearest project-local profile.yaml, unless an explicit
   * -p/XANO_PROFILE was given (in which case the local file is ignored).
   */
  private loadLocalProfile(): null | {config: LocalProfileConfig; path: string} {
    if (argvHasProfileFlag(process.argv, process.env)) {
      return null
    }

    // Walks up to the filesystem root (git-style). parseLocalProfile returns
    // null for a profile.yaml with no recognized keys, so an unrelated file
    // belonging to another tool is ignored rather than hijacked.
    const filePath = findLocalProfilePath(process.cwd())
    if (!filePath) {
      return null
    }

    let config: LocalProfileConfig | null
    try {
      config = parseLocalProfile(fs.readFileSync(filePath, 'utf8'))
    } catch (error) {
      this.error(`${filePath}: ${(error as Error).message}`)
    }

    if (!config) {
      this.warn(`Ignoring ${filePath}: no recognized profile keys found.`)
      return null
    }

    return {config, path: filePath}
  }

  /** Print the one-line target banner when a local profile.yaml is in effect. */
  private maybePrintLocalProfileBanner(): void {
    if (!this.localProfile || this.isJsonOutput()) {
      return
    }

    // Credential-management commands (the `profile` topic) operate on the
    // credentials store directly and intentionally ignore the project-local
    // pin, so the banner would be misleading for them.
    if (this.id?.startsWith('profile')) {
      return
    }

    const {config, path: filePath} = this.localProfile
    const profileName = config.profile ?? this.getDefaultProfile()
    const relativePath = path.relative(process.cwd(), filePath) || path.basename(filePath)
    this.log(formatLocalProfileBanner(profileName, config.workspace, relativePath))
  }
}

/** Human-friendly label for a build status stage. */
function stageLabel(status: string): string {
  switch (status) {
    case 'building': {
      return 'Installing & building (npm)'
    }

    case 'ok': {
      return 'Finishing'
    }

    case 'pending': {
      return 'Queued'
    }

    case 'publishing': {
      return 'Publishing files'
    }

    default: {
      return status
    }
  }
}
