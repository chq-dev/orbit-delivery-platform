import 'dotenv/config'
import { spawn } from 'node:child_process'
import {
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  privateDecrypt,
  randomBytes,
  randomUUID,
  constants,
} from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir, hostname, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import {
  parseFeishuAgentConfig,
  parseFeishuAgentRepoPaths,
  publicFeishuAgentConfig,
  validateFeishuAgentConfig,
  type FeishuAgentPublicConfig,
  type FeishuAgentStoredConfig,
} from '../services/feishuAgentConfig.js'
import { codexBinaryError, resolveCodexBinary } from '../services/codexBinaryService.js'
import { configurePlatformHttpClient } from '../domain/platformHttp.js'
import {
  buildFeishuMcpLoginCommand,
  feishuMcpCredentialEnv,
  inspectFeishuMcpAuth,
  resolveFeishuMcpRuntime,
  type FeishuMcpPublicStatus,
} from '../services/feishuMcpService.js'
import {
  resolveMeegleMcpRuntime,
  type MeegleMcpPublicStatus,
} from '../services/meegleMcpService.js'
import {
  readJenkinsBuildStatus,
  readJenkinsJob,
  triggerJenkinsJob,
  type JenkinsBuildSpec,
} from '../services/jenkinsService.js'
import {
  buildFailedDeliveryPipelinePayload,
  buildLocalDeliveryCommand,
  createLocalDeliveryAgentSteps,
  describeFetchError,
  fetchJsonWithRetry,
  deliveryTimeoutFailureMessage,
  LOCAL_DELIVERY_CONTRACT_VERSION,
  localDeliveryBootstrapEndpoints,
  parseLocalDeliveryAgentRequest,
  resolveLocalDeliveryTarget,
  resolveLocalDeliveryBranch,
  resolveLocalDeliveryFailureStep,
  supportsLocalDeliveryContract,
  updateLocalDeliveryAgentStep,
  type LocalDeliveryAgentRequest,
  type LocalDeliveryBootstrap,
  type LocalDeliveryAgentStep,
} from '../services/localDeliveryAgentService.js'
import {
  materializeDeliveryScreenshots,
  parseDeliveryScreenshots,
} from '../services/deliveryContextAssets.js'
import { executeLocalProjectBuild } from '../services/localProjectBuildExecutor.js'
import {
  DELIVERY_SCREENSHOT_REQUEST_MAX_BYTES,
  MAX_DELIVERY_SCREENSHOTS,
  MAX_DELIVERY_SCREENSHOT_BYTES,
  MAX_DELIVERY_SCREENSHOTS_TOTAL_BYTES,
} from '../../src/deliveryContext.js'
import {
  DELIVERY_CODEX_PHASES,
  deliveryDesignReportExists,
  deliveryWorkspaceFiles,
  inferDeliveryCodexPhase,
  latestDeliveryArtifactActivity,
  nextDeliveryCodexPhase,
  parseGitNumstat,
  parseGitStatusPaths,
  readDeliveryCodexPhaseMarker,
  resetDeliveryCodexPhaseMarker,
  type DeliveryCodexPhase,
} from '../services/localDeliveryPhase.js'

interface CommandResult {
  stdout: string
  stderr: string
  exitCode: number
  timedOut?: boolean
  aborted?: boolean
}

interface LoginChallenge {
  verificationUri: string
  verificationUriComplete: string
  userCode: string
  expiresAt: number
}

interface PendingLogin extends LoginChallenge {
  clientId: string
  deviceCode: string
}

interface LastRun {
  at: string
  status: 'success' | 'failed'
  summary?: unknown
  error?: string
}

interface PendingAgentPairing {
  clientId: string
  clientName: string
  pairingSecret: string
  platformBaseUrl: string
  projectKey: string
  publicKey: string
  privateKey: string
}

interface AgentSyncResult {
  fetched: number
  upserted: number
  archived: number
  skipped: number
  message: string
  syncedAt: string
}

type LocalDeliveryJobStatus = 'running' | 'succeeded' | 'failed'

interface LocalDeliveryJob {
  id: string
  commandId?: string
  status: LocalDeliveryJobStatus
  stage: string
  workItemId: string
  repoId: string
  localPath?: string
  branch?: string
  steps: LocalDeliveryAgentStep[]
  startedAt: string
  lastActivityAt?: string
  processId?: number
  processAlive?: boolean
  workspaceChangedAt?: string
  changedFileCount?: number
  diffAddedLines?: number
  diffRemovedLines?: number
  recentChangedFiles?: string[]
  artifactChangedAt?: string
  artifactChangedFile?: string
  finishedAt?: string
  result?: unknown
  error?: string
}

function processGroupAlive(pid: number | undefined): boolean | undefined {
  if (!pid) return undefined
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, 0)
    return true
  } catch {
    return false
  }
}

function deliveryJobSummary(job: LocalDeliveryJob): LocalDeliveryJob {
  return {
    id: job.id,
    commandId: job.commandId,
    status: job.status,
    stage: job.stage,
    workItemId: job.workItemId,
    repoId: job.repoId,
    localPath: job.localPath,
    branch: job.branch,
    steps: job.steps,
    startedAt: job.startedAt,
    lastActivityAt: job.lastActivityAt,
    processId: job.processId,
    processAlive:
      job.status === 'running' ? processGroupAlive(job.processId) : undefined,
    workspaceChangedAt: job.workspaceChangedAt,
    changedFileCount: job.changedFileCount,
    diffAddedLines: job.diffAddedLines,
    diffRemovedLines: job.diffRemovedLines,
    recentChangedFiles: job.recentChangedFiles,
    artifactChangedAt: job.artifactChangedAt,
    artifactChangedFile: job.artifactChangedFile,
    finishedAt: job.finishedAt,
    result: job.result,
    error: job.error,
  }
}

const agentHost = process.env.FEISHU_AGENT_HOST?.trim() || '127.0.0.1'
const agentPort = positiveInteger(process.env.FEISHU_AGENT_PORT, 18_787)
const heartbeatIntervalMs = positiveInteger(
  process.env.FEISHU_AGENT_HEARTBEAT_INTERVAL_MS,
  10_000,
)
const loginPollIntervalMs = positiveInteger(
  process.env.FEISHU_AGENT_LOGIN_POLL_INTERVAL_MS,
  3_000,
)
const deliveryTimeoutMs = positiveInteger(
  process.env.FEISHU_AGENT_DELIVERY_TIMEOUT_MS,
  210 * 60_000,
)
const meegleCommand = process.env.MEEGLE_BIN?.trim() || 'meegle'
const localBuildTimeoutMs = positiveInteger(
  process.env.LOCAL_BUILD_TIMEOUT_MS,
  30 * 60_000,
)
const deviceUploadTimeoutMs = positiveInteger(
  process.env.DEVICE_UPLOAD_TIMEOUT_MS,
  10 * 60_000,
)
const meegleHost = process.env.MEEGLE_HOST?.trim() || 'project.feishu.cn'
const npmCommand = process.env.NPM_BIN?.trim() || 'npm'
const workspaceRoot = process.cwd()
const standaloneSyncCliPath = process.env.ORBIT_FEISHU_SYNC_CLI?.trim()
const standaloneDeliveryCliPath = process.env.ORBIT_LOCAL_DELIVERY_CLI?.trim()
const configPath = resolve(
  process.env.FEISHU_AGENT_CONFIG_PATH?.trim() ||
    resolve(homedir(), '.config', 'orbit', 'feishu-sync.json'),
)
const configuredClientId = process.env.FEISHU_AGENT_CLIENT_ID?.trim()
const configuredClientName = process.env.FEISHU_AGENT_CLIENT_NAME?.trim()
const pairingPlatformBaseUrl = (
  process.env.FEISHU_AGENT_PLATFORM_URL?.trim() ||
  process.env.PLATFORM_BASE_URL?.trim() ||
  'https://8.145.45.84'
).replace(/\/$/, '')
const pairingProjectKey = process.env.FEISHU_PROJECT_KEY?.trim() || 'rjcloud'
const pairingStatePath = `${configPath}.pairing`
configurePlatformHttpClient()
const allowedOrigins = new Set(
  (
    process.env.FEISHU_AGENT_ALLOWED_ORIGINS ||
    [
      'https://8.145.45.84',
      'http://8.145.45.84:8787',
      'https://8.145.45.84:8787',
      'http://localhost:8787',
      'https://localhost:8787',
      'http://127.0.0.1:8787',
      'https://127.0.0.1:8787',
      'http://localhost:4173',
      'https://localhost:4173',
      'http://127.0.0.1:4173',
      'https://127.0.0.1:4173',
      'http://localhost:5173',
      'http://127.0.0.1:5173',
    ].join(',')
  )
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
)

let pendingLogin: PendingLogin | null = null
let running = false
let lastRun: LastRun | null = null
let deliveryJob: LocalDeliveryJob | null = null
let deliveryAbortController: AbortController | null = null
let heartbeatPromise: Promise<boolean> | null = null
let pairingInFlight = false
let pairingPollQueued = false
let meegleSetupInFlight = false
let lastPairingError = ''
let loginPollInFlight = false
let lastHeartbeatAt = ''
let lastHeartbeatError = ''
let lastDeliveryProgressError = ''
let deliveryProgressInFlight = false
let deliveryProgressQueued = false
const activeCommandIds = new Set<string>()
let cachedAuth: Awaited<ReturnType<typeof authStatus>> | null = null
let cachedAuthAt = 0
let cachedMeegleUser: MeegleCurrentUser | null = null
let cachedMeegleUserAt = 0
let cachedMcpAuth: ReturnType<typeof inspectFeishuMcpAuth> | null = null
let cachedMcpAuthAt = 0
let cachedMcpAuthKey = ''

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function parseJson(textValue: string): unknown {
  const trimmed = textValue.trim()
  if (!trimmed) return undefined
  const candidates = [trimmed]
  for (let index = trimmed.indexOf('{'); index >= 0; index = trimmed.indexOf('{', index + 1)) {
    candidates.push(trimmed.slice(index))
  }
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(candidates[index])
    } catch {
      // Command output may contain progress lines before the JSON document.
    }
  }
  return undefined
}

function readConfig(): FeishuAgentStoredConfig | null {
  if (!existsSync(configPath)) return null
  try {
    const config = parseFeishuAgentConfig(JSON.parse(readFileSync(configPath, 'utf8')))
    if (!config) return null
    const rawRepoPaths = process.env.FEISHU_AGENT_REPO_PATHS?.trim()
    if (!rawRepoPaths) return ensureClientIdentity(config)
    let environmentRepoPaths: unknown
    try {
      environmentRepoPaths = JSON.parse(rawRepoPaths)
    } catch {
      console.error('FEISHU_AGENT_REPO_PATHS 必须是 JSON 对象，已忽略该环境变量')
      return ensureClientIdentity(config)
    }
    try {
      return ensureClientIdentity({
        ...config,
        repoPaths: {
          ...config.repoPaths,
          ...parseFeishuAgentRepoPaths(environmentRepoPaths, true),
        },
      })
    } catch (error) {
      console.error(
        `FEISHU_AGENT_REPO_PATHS 无效，已忽略该环境变量：${errorMessage(error)}`,
      )
      return ensureClientIdentity(config)
    }
  } catch {
    return null
  }
}

function ensureClientIdentity(config: FeishuAgentStoredConfig): FeishuAgentStoredConfig {
  const clientId =
    (configuredClientId && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(configuredClientId)
      ? configuredClientId
      : undefined) ||
    config.clientId ||
    randomUUID()
  const clientName = configuredClientName?.slice(0, 120) || config.clientName || hostname()
  if (config.clientId === clientId && config.clientName === clientName) return config
  const next = { ...config, clientId, clientName }
  try {
    writeConfig(next)
  } catch (error) {
    console.error(`保存客户端标识失败：${errorMessage(error)}`)
  }
  return next
}

function writeConfig(config: FeishuAgentStoredConfig): void {
  mkdirSync(dirname(configPath), { recursive: true })
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(configPath, 0o600)
  } catch {
    // Best-effort protection on platforms without POSIX permissions.
  }
}

function pairingVerificationCode(publicKey: string): string {
  const fingerprint = createHash('sha256')
    .update(createPublicKey(publicKey).export({ type: 'spki', format: 'der' }))
    .digest('hex')
    .slice(0, 12)
    .toUpperCase()
  return `${fingerprint.slice(0, 4)}-${fingerprint.slice(4, 8)}-${fingerprint.slice(8)}`
}

function pairingPlatformUrl(value: unknown): string {
  const candidate = text(value)
  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    throw new Error('平台地址不是有效的 URL')
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('平台地址必须是无凭据的 HTTP(S) 网站根地址')
  }
  return url.origin
}

function readPendingAgentPairing(targetPlatformBaseUrl?: string): PendingAgentPairing {
  if (existsSync(pairingStatePath)) {
    try {
      const stored = JSON.parse(readFileSync(pairingStatePath, 'utf8')) as Partial<PendingAgentPairing>
      if (
        typeof stored.clientId === 'string' &&
        typeof stored.clientName === 'string' &&
        typeof stored.pairingSecret === 'string' &&
        typeof stored.platformBaseUrl === 'string' &&
        typeof stored.projectKey === 'string' &&
        typeof stored.publicKey === 'string' &&
        typeof stored.privateKey === 'string'
      ) {
        const pending = stored as PendingAgentPairing
        const platformBaseUrl =
          targetPlatformBaseUrl || pending.platformBaseUrl || pairingPlatformBaseUrl
        if (pending.platformBaseUrl !== platformBaseUrl || pending.projectKey !== pairingProjectKey) {
          const updated = {
            ...pending,
            platformBaseUrl,
            projectKey: pairingProjectKey,
          }
          writeFileSync(pairingStatePath, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 })
          try {
            chmodSync(pairingStatePath, 0o600)
          } catch {
            // Best-effort protection on platforms without POSIX permissions.
          }
          return updated
        }
        return pending
      }
    } catch {
      // Regenerate an invalid pending pairing file.
    }
  }

  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const currentConfig = readConfig()
  const clientId =
    configuredClientId && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(configuredClientId)
      ? configuredClientId
      : currentConfig?.clientId || randomUUID()
  const state: PendingAgentPairing = {
    clientId,
    clientName: configuredClientName?.slice(0, 120) || currentConfig?.clientName || hostname(),
    pairingSecret: randomBytes(32).toString('hex'),
    platformBaseUrl:
      targetPlatformBaseUrl || currentConfig?.platformBaseUrl || pairingPlatformBaseUrl,
    projectKey: pairingProjectKey,
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
  }
  mkdirSync(dirname(pairingStatePath), { recursive: true })
  writeFileSync(pairingStatePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  try {
    chmodSync(pairingStatePath, 0o600)
  } catch {
    // Best-effort protection on platforms without POSIX permissions.
  }
  return state
}

async function pollAgentPairing(): Promise<void> {
  if (pairingInFlight) {
    pairingPollQueued = true
    return
  }
  if (readConfig() && !existsSync(pairingStatePath)) return
  pairingInFlight = true
  try {
    const pairing = readPendingAgentPairing()
    const response = await fetch(
      `${pairing.platformBaseUrl}/api/integrations/feishu/agent/pairing/poll`,
      {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: pairing.clientId,
          clientName: pairing.clientName,
          machineName: hostname(),
          platformBaseUrl: pairing.platformBaseUrl,
          projectKey: pairing.projectKey,
          publicKey: pairing.publicKey,
          pairingSecret: pairing.pairingSecret,
        }),
        signal: AbortSignal.timeout(15_000),
      },
    )
    if (!response.ok) throw new Error(`HTTP ${response.status}：${await responseMessage(response)}`)
    const result = await response.json() as { status?: unknown; configCiphertext?: unknown }
    if (result.status === 'pending') {
      const message = `等待账号中心批准本机客户端 ${pairing.clientName}（${pairing.clientId.slice(0, 8)}），校验码 ${pairingVerificationCode(pairing.publicKey)}`
      if (message !== lastPairingError) {
        console.log(message)
        lastPairingError = message
      }
      return
    }
    if (result.status !== 'approved' || typeof result.configCiphertext !== 'string') {
      throw new Error('平台未返回有效的客户端绑定配置')
    }

    const envelope = JSON.parse(result.configCiphertext) as {
      encryptedKey?: unknown
      iv?: unknown
      tag?: unknown
      ciphertext?: unknown
    }
    if (
      typeof envelope.encryptedKey !== 'string' ||
      typeof envelope.iv !== 'string' ||
      typeof envelope.tag !== 'string' ||
      typeof envelope.ciphertext !== 'string'
    ) {
      throw new Error('平台返回的客户端配置密文格式不正确')
    }
    const key = privateDecrypt(
      {
        key: createPrivateKey(pairing.privateKey),
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      Buffer.from(envelope.encryptedKey, 'base64'),
    )
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))
    const configJson = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8')
    const configured = validateFeishuAgentConfig(JSON.parse(configJson))
    if (configured.clientId !== pairing.clientId) {
      throw new Error('平台代理返回了其他客户端的绑定配置')
    }
    writeConfig({
      ...configured,
      clientId: pairing.clientId,
      clientName: pairing.clientName,
    })
    rmSync(pairingStatePath, { force: true })
    lastPairingError = ''
    console.log(`本机已完成平台登记：${pairing.clientName}（${pairing.clientId.slice(0, 8)}）`)
    void sendHeartbeat()
  } catch (error) {
    const message = `平台客户端登记请求失败：${errorMessage(error)}`
    if (message !== lastPairingError) {
      console.error(message)
      lastPairingError = message
    }
  } finally {
    pairingInFlight = false
    if (pairingPollQueued) {
      pairingPollQueued = false
      void pollAgentPairing()
    }
  }
}

interface RunCommandOptions {
  signal?: AbortSignal
  onSpawn?: (pid: number | undefined) => void
  cwd?: string
}

function runCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout = 60_000,
  onStdoutLine?: (line: string) => void,
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(
      command,
      args,
      {
        cwd: options.cwd ?? workspaceRoot,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      },
    )
    const maxOutput = 32 * 1024 * 1024
    const append = (current: string, chunk: unknown): string => {
      const next = `${current}${String(chunk)}`
      return next.length > maxOutput ? next.slice(-maxOutput) : next
    }
    let stdout = ''
    let stderr = ''
    let stdoutLineBuffer = ''
    let timedOut = false
    let aborted = false
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const killChild = (): void => {
      if (process.platform !== 'win32' && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
          return
        } catch {
          // Fall back to killing the direct child when the process group is gone.
        }
      }
      child.kill('SIGKILL')
    }
    const onAbort = (): void => {
      if (settled) return
      aborted = true
      killChild()
      finish(130)
    }
    const finish = (exitCode: number): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolvePromise({ stdout, stderr, exitCode, timedOut, aborted })
    }
    timer = setTimeout(() => {
      timedOut = true
      killChild()
    }, timeout)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    options.onSpawn?.(child.pid)
    if (options.signal?.aborted) onAbort()
    child.stdout?.on('data', (chunk) => {
      const text = String(chunk)
      stdout = append(stdout, text)
      if (!onStdoutLine) return
      stdoutLineBuffer += text
      for (let newline = stdoutLineBuffer.indexOf('\n'); newline >= 0; newline = stdoutLineBuffer.indexOf('\n')) {
        const line = stdoutLineBuffer.slice(0, newline).replace(/\r$/, '')
        stdoutLineBuffer = stdoutLineBuffer.slice(newline + 1)
        onStdoutLine(line)
      }
    })
    child.stderr?.on('data', (chunk) => {
      stderr = append(stderr, chunk)
    })
    child.on('error', (error) => {
      stderr = append(stderr, `\n${error.message}`)
      finish(1)
    })
    child.on('close', (code, signal) => {
      if (onStdoutLine && stdoutLineBuffer) onStdoutLine(stdoutLineBuffer)
      finish(typeof code === 'number' ? code : signal ? 1 : 0)
    })
    // Codex reads piped stdin until EOF before starting a non-interactive run.
    // Close it immediately so a long-running agent never waits for input.
    child.stdin?.end()
    child.stdin?.on('error', () => undefined)
  })
}

async function authStatus(): Promise<{
  available: boolean
  authenticated: boolean
  reason?: string
  host?: string
}> {
  const result = await runCommand(
    meegleCommand,
    ['auth', 'status', '--format', 'json'],
    process.env,
    20_000,
  )
  const payload = parseJson(result.stdout) ?? parseJson(result.stderr)
  if (isRecord(payload)) {
    return {
      available: true,
      authenticated: result.exitCode === 0 && payload.authenticated === true,
      reason: text(payload.reason) || undefined,
      host: text(payload.host) || undefined,
    }
  }
  return {
    available: result.exitCode === 0,
    authenticated: false,
    reason: result.stderr.trim() || '无法读取 Meegle 登录状态',
  }
}

async function currentAuthStatus(
  force = false,
): Promise<Awaited<ReturnType<typeof authStatus>>> {
  if (!force && cachedAuth && Date.now() - cachedAuthAt < 20_000) {
    return cachedAuth
  }
  cachedAuth = await authStatus()
  cachedAuthAt = Date.now()
  return cachedAuth
}

interface MeegleCurrentUser {
  userKey: string
  name: string
  email?: string
}

async function currentMeegleUser(force = false): Promise<MeegleCurrentUser | undefined> {
  if (!force && cachedMeegleUser && Date.now() - cachedMeegleUserAt < 60_000) {
    return cachedMeegleUser
  }
  const result = await runCommand(
    meegleCommand,
    ['user', 'me', '--format', 'json'],
    process.env,
    20_000,
  )
  const payload = parseJson(result.stdout) ?? parseJson(result.stderr)
  if (result.exitCode !== 0 || !isRecord(payload)) {
    cachedMeegleUser = null
    cachedMeegleUserAt = Date.now()
    return undefined
  }
  const userKey = text(payload.user_key) || text(payload.userKey)
  const name =
    text(payload.name_cn) || text(payload.name_en) || text(payload.name) || text(payload.email)
  if (!userKey && !name) {
    cachedMeegleUser = null
    cachedMeegleUserAt = Date.now()
    return undefined
  }
  cachedMeegleUser = {
    userKey,
    name,
    ...(text(payload.email) ? { email: text(payload.email) } : {}),
  }
  cachedMeegleUserAt = Date.now()
  return cachedMeegleUser
}

async function currentFeishuMcpStatus(force = false): Promise<FeishuMcpPublicStatus> {
  const resolution = resolveFeishuMcpRuntime()
  if (!resolution.status.available) return resolution.status
  const key = `${resolution.command ?? ''}\u0000${resolution.configPath ?? ''}`
  if (!force && cachedMcpAuth && cachedMcpAuthKey === key && Date.now() - cachedMcpAuthAt < 60_000) {
    return {
      ...resolution.status,
      authenticated: cachedMcpAuth.authenticated,
      reason: cachedMcpAuth.reason,
    }
  }
  const auth = inspectFeishuMcpAuth(resolution)
  cachedMcpAuth = auth
  cachedMcpAuthAt = Date.now()
  cachedMcpAuthKey = key
  return {
    ...resolution.status,
    authenticated: auth.authenticated,
    reason: auth.reason,
  }
}

async function loginFeishuMcp(): Promise<{ authenticated: true }> {
  const resolution = resolveFeishuMcpRuntime()
  if (!resolution.status.configured) {
    throw new Error('飞书 MCP 尚未配置，请先在当前 Mac 配置 ~/.lark-mcp/config.json 中的 appId 和 appSecret')
  }
  if (!resolution.status.available || !resolution.command) {
    throw new Error(resolution.status.reason ?? '飞书 MCP 命令不可用')
  }

  const result = await runCommand(
    resolution.command,
    buildFeishuMcpLoginCommand(resolution),
    { ...process.env, ...feishuMcpCredentialEnv(resolution) },
    15 * 60_000,
  )
  if (result.timedOut) throw new Error('飞书 MCP 登录等待超时，请重新发起登录')
  if (result.exitCode !== 0) {
    throw new Error(`飞书 MCP 登录未完成（退出码 ${result.exitCode}），请检查浏览器中的授权结果后重试`)
  }

  cachedMcpAuth = null
  cachedMcpAuthAt = 0
  cachedMcpAuthKey = ''
  const status = await currentFeishuMcpStatus(true)
  if (!status.authenticated) {
    throw new Error(status.reason || '飞书 MCP 登录流程已结束，但未检测到有效登录态')
  }
  return { authenticated: true }
}

async function currentHealth(): Promise<{
  ok: true
  version: number
  config: ReturnType<typeof publicFeishuAgentConfig>
  meegle: Awaited<ReturnType<typeof authStatus>> & {
    currentUser?: MeegleCurrentUser
  }
  running: boolean
  lastRun: LastRun | null
  pendingLogin: LoginChallenge | null
  lastHeartbeatAt?: string
  lastHeartbeatError?: string
  delivery: LocalDeliveryJob | null
  deliveryTimeoutMs: number
  deliveryScreenshots: {
    supported: true
    maxCount: number
    maxScreenshotBytes: number
    maxTotalBytes: number
    requestBodyBytes: number
  }
  deliveryCapabilities: {
    defectResolutionArtifact: true
    failureStageFromExecutor: true
  }
  projectBuildCapabilities: {
    localBuildUpload: true
    deviceType: true
    buildStatusRead: true
    projectCommandDiscovery: true
    deviceAccountCredentials: true
  }
  feishuMcp: FeishuMcpPublicStatus
  meegleMcp: MeegleMcpPublicStatus
  codex: {
    available: boolean
    path?: string
  }
}> {
  const config = readConfig()
  const pendingPairing =
    existsSync(pairingStatePath) ? readPendingAgentPairing() : undefined
  const auth = await currentAuthStatus()
  const currentUser = auth.authenticated ? await currentMeegleUser() : undefined
  const feishuMcp = await currentFeishuMcpStatus()
  const meegleMcp = resolveMeegleMcpRuntime()
  const codexBinary = resolveCodexBinary()
  return {
    ok: true,
    version: 18,
    config: {
      ...publicFeishuAgentConfig(config),
      ...(pendingPairing
        ? { clientId: pendingPairing.clientId, clientName: pendingPairing.clientName }
        : {}),
    },
    meegle: { ...auth, ...(currentUser ? { currentUser } : {}) },
    running,
    lastRun,
    pendingLogin,
    lastHeartbeatAt: lastHeartbeatAt || undefined,
    lastHeartbeatError: lastHeartbeatError || undefined,
    delivery: deliveryJob ? deliveryJobSummary(deliveryJob) : null,
    deliveryTimeoutMs,
    deliveryScreenshots: {
      supported: true,
      maxCount: MAX_DELIVERY_SCREENSHOTS,
      maxScreenshotBytes: MAX_DELIVERY_SCREENSHOT_BYTES,
      maxTotalBytes: MAX_DELIVERY_SCREENSHOTS_TOTAL_BYTES,
      requestBodyBytes: DELIVERY_SCREENSHOT_REQUEST_MAX_BYTES,
    },
    deliveryCapabilities: {
      defectResolutionArtifact: true,
      failureStageFromExecutor: true,
    },
    projectBuildCapabilities: {
      localBuildUpload: true,
      deviceType: true,
      buildStatusRead: true,
      projectCommandDiscovery: true,
      deviceAccountCredentials: true,
    },
    feishuMcp,
    meegleMcp: meegleMcp.status,
    codex: {
      available: Boolean(codexBinary),
      path: codexBinary,
    },
  }
}

function localConnectionSnapshot(): {
  configured: boolean
  connected: boolean
  pendingApproval: boolean
  clientId?: string
  clientName?: string
  platformBaseUrl?: string
  verificationCode?: string
  lastHeartbeatAt?: string
  lastHeartbeatError?: string
  lastPairingError?: string
} {
  const config = readConfig()
  const pendingPairing =
    existsSync(pairingStatePath) ? readPendingAgentPairing() : undefined
  return {
    configured: Boolean(config),
    connected: Boolean(config && lastHeartbeatAt && !lastHeartbeatError),
    pendingApproval: Boolean(pendingPairing),
    clientId: config?.clientId ?? pendingPairing?.clientId,
    clientName: config?.clientName ?? pendingPairing?.clientName,
    platformBaseUrl: config?.platformBaseUrl ?? pendingPairing?.platformBaseUrl,
    ...(pendingPairing
      ? { verificationCode: pairingVerificationCode(pendingPairing.publicKey) }
      : {}),
    ...(lastHeartbeatAt ? { lastHeartbeatAt } : {}),
    ...(lastHeartbeatError ? { lastHeartbeatError } : {}),
    ...(lastPairingError ? { lastPairingError } : {}),
  }
}

function nonNegativeInteger(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0
}

function summaryFromOutput(stdout: string): AgentSyncResult | undefined {
  const payload = parseJson(stdout)
  if (!isRecord(payload) || typeof payload.projectKey !== 'string') return undefined
  const created = nonNegativeInteger(payload.created)
  const updated = nonNegativeInteger(payload.updated)
  const fetched = nonNegativeInteger(payload.fetched) || created + updated
  const archived = nonNegativeInteger(payload.archived)
  const skipped = nonNegativeInteger(payload.skipped)
  const warnings = Array.isArray(payload.warnings)
    ? payload.warnings.map(text).filter(Boolean)
    : []
  return {
    fetched,
    upserted: created + updated,
    archived,
    skipped,
    message: `已从飞书同步 ${fetched} 条工作项，新增 ${created} 条、更新 ${updated} 条${
      archived > 0 ? `、归档 ${archived} 条` : ''
    }${warnings.length > 0 ? `；${warnings.join('；')}` : ''}`,
    syncedAt: text(payload.syncedAt) || new Date().toISOString(),
  }
}

async function runSync(): Promise<AgentSyncResult> {
  if (running) throw new Error('同步正在执行，请稍后')
  const config = readConfig()
  if (!config) throw new Error('本机同步代理尚未绑定平台同步密钥')
  const auth = await authStatus()
  if (!auth.available) throw new Error('本机未安装可用的 Meegle CLI')
  if (!auth.authenticated) throw new Error('Meegle 尚未登录，请先完成飞书设备授权')

  running = true
  try {
    const result = await runCommand(
      standaloneSyncCliPath ? process.execPath : npmCommand,
      standaloneSyncCliPath ? [standaloneSyncCliPath] : ['run', 'sync:feishu'],
      {
        ...process.env,
        PLATFORM_BASE_URL: config.platformBaseUrl,
        PLATFORM_SYNC_TOKEN: config.syncToken,
        FEISHU_PROJECT_KEY: config.projectKey,
        FEISHU_SYNC_FULL: 'true',
        ...(config.repoId ? { FEISHU_DEFAULT_REPO_ID: config.repoId } : {}),
      },
      15 * 60_000,
    )
    if (result.exitCode !== 0) {
      const message = result.stderr.trim() || result.stdout.trim() || '飞书同步失败'
      lastRun = { at: new Date().toISOString(), status: 'failed', error: message }
      throw new Error(message)
    }
    const summary = summaryFromOutput(result.stdout) ?? {
      fetched: 0,
      upserted: 0,
      archived: 0,
      skipped: 0,
      message: '飞书同步完成',
      syncedAt: new Date().toISOString(),
    }
    lastRun = { at: new Date().toISOString(), status: 'success', summary }
    return summary
  } finally {
    running = false
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function optionalText(value: unknown): string | undefined {
  return text(value) || undefined
}

function setStep(
  job: LocalDeliveryJob,
  key: string,
  status: LocalDeliveryAgentStep['status'],
  log?: string,
): void {
  updateLocalDeliveryAgentStep(job.steps, key, status, log)
  job.lastActivityAt = new Date().toISOString()
  if (status === 'running') {
    job.stage = job.steps.find((step) => step.key === key)?.name ?? job.stage
  }
  scheduleDeliveryProgress(job)
}

async function fetchPlatformHealth(
  job: LocalDeliveryJob,
  config: FeishuAgentStoredConfig,
): Promise<unknown> {
  return fetchJsonWithRetry<unknown>(`${config.platformBaseUrl}/api/health`, {
    label: '读取平台版本',
    attempts: 3,
    timeoutMs: 12_000,
    onRetry: ({ attempt, attempts, error, delayMs }) => {
      setStep(
        job,
        'connectivity',
        'running',
        `第 ${attempt}/${attempts} 次连接平台失败：${error}；${delayMs}ms 后重试`,
      )
    },
  })
}

async function fetchDeliveryBootstrap(
  job: LocalDeliveryJob,
  config: FeishuAgentStoredConfig,
  workItemId: string,
): Promise<LocalDeliveryBootstrap> {
  const headers = { authorization: `Bearer ${config.syncToken}` }
  const endpoints = localDeliveryBootstrapEndpoints(
    config.platformBaseUrl,
    workItemId,
  )
  const retryLog = (label: string) =>
    ({ attempt, attempts, error }: { attempt: number; attempts: number; error: string }) => {
      setStep(
        job,
        'connectivity',
        'running',
        `第 ${attempt}/${attempts} 次${label}失败：${error}；准备重试`,
      )
    }
  const [repositoriesPayload, contextPayload] = await Promise.all([
    fetchJsonWithRetry<unknown>(endpoints.repositories, {
      label: '读取平台仓库配置',
      attempts: 2,
      timeoutMs: 15_000,
      init: { headers },
      onRetry: retryLog('读取平台仓库配置'),
    }),
    fetchJsonWithRetry<unknown>(
      endpoints.workItem,
      {
        label: '读取平台工作项配置',
        attempts: 2,
        timeoutMs: 15_000,
        init: { headers },
        onRetry: retryLog('读取平台工作项配置'),
      },
    ),
  ])
  if (!Array.isArray(repositoriesPayload)) {
    throw new Error('平台返回的仓库数据格式不正确')
  }
  if (!isRecord(contextPayload) || !isRecord(contextPayload.workItem)) {
    throw new Error('平台返回的工作项数据格式不正确')
  }
  const workItem = contextPayload.workItem
  return {
    repositories: repositoriesPayload.filter(isRecord).map((repository) => ({
      ...repository,
      id: text(repository.id),
      name: optionalText(repository.name),
      url: optionalText(repository.url),
      branch: optionalText(repository.branch),
      localPath: optionalText(repository.localPath),
    })) as unknown as LocalDeliveryBootstrap['repositories'],
    workItems: [
      {
        id: text(workItem.id),
        type: workItem.type === 'requirement' || workItem.type === 'defect'
          ? workItem.type
          : undefined,
        title: optionalText(workItem.title),
        repoId: optionalText(workItem.repoId),
        branch: optionalText(workItem.branch),
      },
    ],
    deliveryContext: contextPayload,
  }
}

async function validateClientCheckout(
  job: LocalDeliveryJob,
  localPath: string,
  configuredBranch?: string,
): Promise<{ checkout: string; branch: string }> {
  setStep(job, 'connectivity', 'running', '正在校验绝对路径、Git 根目录与目标分支')
  if (!isAbsolute(localPath)) throw new Error(`客户端代码路径必须是绝对路径：${localPath}`)
  if (!existsSync(localPath) || !statSync(localPath).isDirectory()) {
    throw new Error(
      `当前执行客户端 ${hostname()} 上不存在代码目录：${localPath}；请确认该路径属于当前客户端，或在 repoPaths 中配置本机路径`,
    )
  }
  const checkout = realpathSync(localPath)
  const root = await runCommand(
    'git',
    ['-C', checkout, 'rev-parse', '--show-toplevel'],
    process.env,
    15_000,
  )
  if (root.exitCode !== 0) {
    throw new Error(`读取 Git 工作区失败：${root.stderr.trim() || root.stdout.trim()}`)
  }
  const gitRoot = realpathSync(root.stdout.trim())
  if (gitRoot !== checkout) {
    throw new Error(`客户端代码路径不是 Git 工作区根目录：${localPath}`)
  }
  const currentBranch = await runCommand(
    'git',
    ['-C', checkout, 'symbolic-ref', '--short', 'HEAD'],
    process.env,
    15_000,
  )
  if (currentBranch.exitCode !== 0) {
    throw new Error(`读取本地分支失败：${currentBranch.stderr.trim() || currentBranch.stdout.trim()}`)
  }
  const actualBranch = currentBranch.stdout.trim()
  const resolved = resolveLocalDeliveryBranch(actualBranch, configuredBranch)
  setStep(
    job,
    'connectivity',
    'success',
    resolved.adapted
      ? `${checkout} · ${resolved.branch}（平台配置 ${resolved.configuredBranch}，已按本机实际分支执行）`
      : `${checkout} · ${resolved.branch}`,
  )
  return { checkout, branch: resolved.branch }
}

function gitRemoteIdentity(value: string): string {
  let host = ''
  let pathname = ''
  try {
    const url = new URL(value)
    host = url.host.toLowerCase()
    pathname = url.pathname
  } catch {
    const match = value.match(/^(?:[^@]+@)?([^:]+):(.+)$/)
    if (!match) return ''
    host = match[1].toLowerCase()
    pathname = `/${match[2]}`
  }
  return `${host}${pathname.replace(/\/+$/, '').replace(/\.git$/i, '')}`
}

async function findExistingRepositoryCheckout(repository: {
  name?: string
  url?: string
}): Promise<string | undefined> {
  const remoteIdentity = gitRemoteIdentity(repository.url ?? '')
  if (!remoteIdentity) return undefined
  const repositoryName = (() => {
    try {
      return basename(new URL(repository.url ?? '').pathname).replace(/\.git$/i, '')
    } catch {
      return basename(repository.name ?? '')
    }
  })()
  const roots = [
    dirname(workspaceRoot),
    join(homedir(), 'Documents', 'workspace', 'ORBIT'),
    join(homedir(), 'workspace', 'ORBIT'),
    join(homedir(), 'Projects'),
    join(homedir(), 'Documents', 'workspace'),
  ]
  const candidates = new Set<string>()
  for (const root of roots) {
    if (!existsSync(root)) continue
    if (repositoryName) candidates.add(join(root, repositoryName))
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory()) candidates.add(join(root, entry.name))
      }
    } catch {
      // Ignore inaccessible or concurrently removed workspace directories.
    }
  }

  for (const candidate of candidates) {
    if (!existsSync(join(candidate, '.git'))) continue
    const topLevel = await runCommand('git', ['-C', candidate, 'rev-parse', '--show-toplevel'], process.env, 5_000)
    if (topLevel.exitCode !== 0) continue
    let checkout: string
    try {
      checkout = realpathSync(topLevel.stdout.trim())
    } catch {
      continue
    }
    if (checkout !== resolve(candidate)) continue
    const remote = await runCommand('git', ['-C', checkout, 'remote', 'get-url', 'origin'], process.env, 5_000)
    if (remote.exitCode === 0 && gitRemoteIdentity(remote.stdout.trim()) === remoteIdentity) {
      return checkout
    }
  }
  return undefined
}

function localDeliveryEnvironment(
  config: FeishuAgentStoredConfig,
  deliveryJobId?: string,
  screenshotPaths: string[] = [],
  bootstrapFile?: string,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    PLATFORM_SYNC_TOKEN: config.syncToken,
    ORBIT_AGENT_CLIENT_ID: config.clientId,
    ...(deliveryJobId ? { ORBIT_DELIVERY_JOB_ID: deliveryJobId } : {}),
  }
  delete environment.ORBIT_DELIVERY_SCREENSHOTS
  delete environment.ORBIT_DELIVERY_BOOTSTRAP_FILE
  if (screenshotPaths.length > 0) {
    environment.ORBIT_DELIVERY_SCREENSHOTS = JSON.stringify(screenshotPaths)
  }
  if (bootstrapFile) {
    environment.ORBIT_DELIVERY_BOOTSTRAP_FILE = bootstrapFile
  }
  for (const key of [
    'FEISHU_INGEST_TOKEN',
    'FEISHU_ACCESS_TOKEN',
    'FEISHU_PLUGIN_SECRET',
    'MEEGLE_USER_ACCESS_TOKEN',
  ]) {
    delete environment[key]
  }
  return environment
}

function commandFailureMessage(result: CommandResult): string {
  if (result.aborted) {
    return '本机交付已由用户终止；Codex 及其子进程已停止，未提交的代码变更保留在工作区'
  }
  if (result.timedOut) {
    return deliveryTimeoutFailureMessage(result.stdout, deliveryTimeoutMs)
  }
  const lines = `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
  const errorIndex = lines.findIndex((line) => line.startsWith('LOCAL_DELIVERY_ERROR:'))
  const recordErrorIndex = lines.findIndex((line) =>
    line.startsWith('LOCAL_DELIVERY_RECORD_ERROR:'),
  )
  if (errorIndex >= 0) {
    const message = lines
      .slice(errorIndex)
      .join('\n')
      .slice('LOCAL_DELIVERY_ERROR:'.length)
      .trim()
    const recordError = recordErrorIndex >= 0
      ? lines[recordErrorIndex]
          .slice('LOCAL_DELIVERY_RECORD_ERROR:'.length)
          .trim()
      : ''
    if (!recordError) return message.slice(0, 4_000)
    const suffix = `\n失败记录回写平台失败：${recordError}`
    return `${message.slice(0, Math.max(0, 4_000 - suffix.length))}${suffix}`
  }
  if (/"workItem"\s*:/.test(result.stdout)) {
    return `本机交付执行中断（退出码 ${result.exitCode}），未收到阶段错误；请检查客户端代理与 delivery-artifacts 下的 codex.log / codex-commit.log`
  }
  const raw = result.stderr.trim() || result.stdout.trim()
  const message = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-30)
    .join('\n')
  return (message || `本地交付命令退出码 ${result.exitCode}`).slice(-4_000)
}

function recordedFailurePipelineId(result: CommandResult): string | undefined {
  const output = `${result.stderr}\n${result.stdout}`
  return output.match(/平台已记录失败流水线\s+(RUN-\d+)/)?.[1]
}

async function recordFailedDeliveryFallback(
  job: LocalDeliveryJob,
  config: FeishuAgentStoredConfig,
  request: LocalDeliveryAgentRequest,
  message: string,
  executorStage?: LocalDeliveryExecutionStage,
): Promise<string> {
  const runningKey = job.steps.find((step) => step.status === 'running')?.key
  const failedStepKey = resolveLocalDeliveryFailureStep(message, runningKey, executorStage)
  const body = buildFailedDeliveryPipelinePayload({
    workItemId: request.workItemId,
    repoId: request.repoId,
    deliveryJobId: job.commandId ?? job.id,
    branch: job.branch,
    localPath: job.localPath,
    error: message,
    failedStepKey,
    autoCommit: request.autoCommit,
    steps: job.steps,
  })
  const response = await fetch(`${config.platformBaseUrl}/api/pipelines/local`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization: `Bearer ${config.syncToken}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) {
    const payload = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status}${payload ? `：${payload.slice(0, 500)}` : ''}`)
  }
  const payload = (await response.json().catch(() => null)) as { id?: unknown } | null
  if (!payload || typeof payload.id !== 'string' || !payload.id) {
    throw new Error('平台未返回失败流水线记录')
  }
  return payload.id
}

const DELIVERY_STEP_ORDER = [
  'connectivity',
  'analysis',
  'ldd',
  'coding',
  'evidence',
  'commit',
  'writeback',
]

function markDeliveryFailure(
  job: LocalDeliveryJob,
  message: string,
  executorStage?: LocalDeliveryExecutionStage,
): void {
  const runningKey = job.steps.find((step) => step.status === 'running')?.key
  const failedKey = resolveLocalDeliveryFailureStep(message, runningKey, executorStage)
  const failedIndex = DELIVERY_STEP_ORDER.indexOf(failedKey)
  job.steps.forEach((step) => {
    const index = DELIVERY_STEP_ORDER.indexOf(step.key)
    if (index < failedIndex) {
      if (step.status === 'running') {
        step.status = 'success'
        step.finishedAt = new Date().toISOString()
        step.log = step.log || '已完成'
      }
      return
    }
    if (step.key === failedKey) {
      step.status = 'failed'
      step.finishedAt = new Date().toISOString()
      step.log = message.slice(0, 2_000)
      return
    }
    if (step.status === 'running') {
      step.status = 'failed'
      step.finishedAt = new Date().toISOString()
      step.log = `前序步骤失败，本步骤未完成：${message.slice(0, 1_000)}`
    }
  })
  const failedStep = job.steps.find((step) => step.key === failedKey)
  job.stage = `本机交付失败：${failedStep?.name ?? '未知步骤'}`
}

const DELIVERY_CODEX_PHASE_LOGS: Record<DeliveryCodexPhase, { running: string; success: string }> = {
  analysis: {
    running: 'Codex 正在分析工作项、验收条件与影响模块',
    success: '工作项分析与影响范围已确认',
  },
  ldd: {
    running: 'Codex 正在生成本次业务涉及的 LDD',
    success: '业务 LDD 已生成',
  },
  coding: {
    running: 'Codex 正在实现业务代码与单元测试',
    success: '业务编码与单元测试已完成',
  },
}

function currentDeliveryCodexPhase(job: LocalDeliveryJob): DeliveryCodexPhase | undefined {
  return [...DELIVERY_CODEX_PHASES]
    .reverse()
    .find((phase) => ['running', 'success'].includes(
      job.steps.find((step) => step.key === phase)?.status ?? '',
    ))
}

function advanceDeliveryCodexPhase(job: LocalDeliveryJob, phase: DeliveryCodexPhase): void {
  const detected = nextDeliveryCodexPhase(currentDeliveryCodexPhase(job), phase)
  if (!detected) return
  const phaseIndex = DELIVERY_CODEX_PHASES.indexOf(detected)
  for (let index = 0; index < phaseIndex; index += 1) {
    const key = DELIVERY_CODEX_PHASES[index]
    if (job.steps.find((step) => step.key === key)?.status !== 'success') {
      setStep(job, key, 'success', DELIVERY_CODEX_PHASE_LOGS[key].success)
    }
  }
  if (job.steps.find((step) => step.key === detected)?.status !== 'success') {
    setStep(job, detected, 'running', DELIVERY_CODEX_PHASE_LOGS[detected].running)
  }
}

type LocalDeliveryExecutionStage =
  | 'connectivity'
  | 'codex'
  | 'evidence'
  | 'commit'
  | 'push'
  | 'writeback'

function finishDeliveryStep(job: LocalDeliveryJob, key: string, log: string): void {
  const step = job.steps.find((entry) => entry.key === key)
  if (!step || step.status === 'success' || step.status === 'failed') return
  setStep(job, key, 'success', log)
}

function advanceDeliveryExecutionStage(
  job: LocalDeliveryJob,
  stage: LocalDeliveryExecutionStage,
): void {
  if (stage === 'connectivity') {
    if (job.steps.find((step) => step.key === 'connectivity')?.status === 'pending') {
      setStep(job, 'connectivity', 'running', '正在读取平台并校验本机仓库与分支')
    }
    return
  }
  if (stage === 'codex') {
    finishDeliveryStep(job, 'connectivity', '平台与本机仓库校验通过')
    if (job.steps.find((step) => step.key === 'analysis')?.status === 'pending') {
      setStep(job, 'analysis', 'running', DELIVERY_CODEX_PHASE_LOGS.analysis.running)
    }
    return
  }
  if (stage === 'evidence') {
    finishDeliveryStep(job, 'analysis', DELIVERY_CODEX_PHASE_LOGS.analysis.success)
    finishDeliveryStep(job, 'ldd', DELIVERY_CODEX_PHASE_LOGS.ldd.success)
    if (job.steps.find((step) => step.key === 'evidence')?.status === 'pending') {
      setStep(job, 'evidence', 'running', '正在确认代码变更与交付报告')
    }
    return
  }
  if (stage === 'commit') {
    finishDeliveryStep(job, 'evidence', '代码变更、设计报告与集成报告已确认')
    if (job.steps.find((step) => step.key === 'commit')?.status === 'pending') {
      setStep(job, 'commit', 'running', '正在执行 AICR 审查并创建本地提交')
    }
    return
  }
  if (stage === 'push') {
    setStep(job, 'commit', 'running', '本地提交已创建，正在推送到远端')
    return
  }
  if (stage === 'writeback') {
    finishDeliveryStep(job, 'commit', '本地提交与推送已完成')
    if (job.steps.find((step) => step.key === 'writeback')?.status === 'pending') {
      setStep(job, 'writeback', 'running', '正在回写平台流水线与交付结果')
    }
  }
}

function startDeliveryCodexPhaseTracker(
  job: LocalDeliveryJob,
  checkout: string,
  workItemId: string,
  env: NodeJS.ProcessEnv,
): () => void {
  let stopped = false
  let inFlight = false
  let workspaceSignature = ''
  let artifactSignature = ''
  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return
    inFlight = true
    try {
      job.lastActivityAt = new Date().toISOString()
      scheduleDeliveryProgress(job)
      const marker = readDeliveryCodexPhaseMarker(checkout, workItemId)
      if (marker) advanceDeliveryCodexPhase(job, marker)
      const status = await runCommand(
        'git',
        ['-C', checkout, 'status', '--porcelain=v1', '-uall', '-z'],
        env,
        10_000,
      )
      if (stopped || status.exitCode !== 0) return
      const changedPaths = parseGitStatusPaths(status.stdout)
      const files = deliveryWorkspaceFiles(changedPaths)
      const artifact = latestDeliveryArtifactActivity(checkout, changedPaths)
      if (artifact && artifact.modifiedAt !== artifactSignature) {
        artifactSignature = artifact.modifiedAt
        job.artifactChangedAt = artifact.modifiedAt
        job.artifactChangedFile = artifact.path
        scheduleDeliveryProgress(job)
      }
      const diff = await runCommand(
        'git',
        ['-C', checkout, 'diff', 'HEAD', '--numstat'],
        env,
        10_000,
      )
      if (stopped) return
      const stats = diff.exitCode === 0 ? parseGitNumstat(diff.stdout) : { added: 0, removed: 0 }
      const signature = `${files.slice().sort().join('\0')}\0${stats.added}\0${stats.removed}`
      if (signature !== workspaceSignature) {
        workspaceSignature = signature
        if (files.length > 0) job.workspaceChangedAt = new Date().toISOString()
        job.changedFileCount = files.length
        job.diffAddedLines = stats.added
        job.diffRemovedLines = stats.removed
        job.recentChangedFiles = files.slice(0, 8)
        scheduleDeliveryProgress(job)
      }
      const detected = inferDeliveryCodexPhase(files, {
        designReport: deliveryDesignReportExists(checkout, workItemId),
      })
      if (detected) advanceDeliveryCodexPhase(job, detected)
    } finally {
      inFlight = false
    }
  }
  void tick().catch(() => undefined)
  const timer = setInterval(() => void tick().catch(() => undefined), 5_000)
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

async function executeLocalDelivery(
  job: LocalDeliveryJob,
  config: FeishuAgentStoredConfig,
  request: LocalDeliveryAgentRequest,
  signal: AbortSignal,
  screenshotPaths: string[],
): Promise<void> {
  let temporaryCheckoutRoot = ''
  let deliveryBootstrapDir = ''
  let deliveryBootstrapFile = ''
  let lastExecutorStage: LocalDeliveryExecutionStage | undefined
  try {
    job.steps = createLocalDeliveryAgentSteps()
    setStep(job, 'connectivity', 'running', '正在连接平台健康检查接口')
    const health = await fetchPlatformHealth(job, config)
    setStep(job, 'connectivity', 'running', '平台连接成功，正在校验真实交付契约')
    if (!supportsLocalDeliveryContract(health)) {
      throw new Error(
        '平台服务端尚未部署真实交付契约，无法保证代码变更、提交和阶段证据；请先升级服务器后重试',
      )
    }
    setStep(
      job,
      'connectivity',
      'running',
      `交付契约版本 ${LOCAL_DELIVERY_CONTRACT_VERSION}，正在读取工作项与仓库配置`,
    )

    job.stage = '读取平台工作项与仓库配置'
    const bootstrap = await fetchDeliveryBootstrap(job, config, request.workItemId)
    if (bootstrap.deliveryContext) {
      deliveryBootstrapDir = mkdtempSync(join(tmpdir(), 'orbit-delivery-bootstrap-'))
      deliveryBootstrapFile = join(deliveryBootstrapDir, 'bootstrap.json')
      writeFileSync(
        deliveryBootstrapFile,
        JSON.stringify({
          repositories: bootstrap.repositories,
          deliveryContext: bootstrap.deliveryContext,
        }),
        { mode: 0o600 },
      )
    }
    setStep(job, 'platform', 'success', '已读取工作项与仓库配置')
    const configuredRepository = bootstrap.repositories.find((entry) => entry.id === request.repoId)
    let repoPaths = config.repoPaths
    const configuredPath = configuredRepository
      ? text(repoPaths[configuredRepository.id]) || text(configuredRepository.localPath)
      : ''
    if (
      configuredRepository &&
      (!configuredPath || !existsSync(join(configuredPath, '.git'))) &&
      !request.temporaryCheckout
    ) {
      setStep(job, 'checkout', 'running', '正在常用 Mac 工作区中查找已有 Git 仓库')
      const detectedPath = await findExistingRepositoryCheckout(configuredRepository)
      if (detectedPath) {
        repoPaths = { ...repoPaths, [configuredRepository.id]: detectedPath }
        writeConfig({
          ...config,
          repoPaths: { ...config.repoPaths, [configuredRepository.id]: detectedPath },
        })
        setStep(job, 'checkout', 'running', `已按 Git 地址找到 Mac 现有仓库：${detectedPath}`)
      }
    }
    const target = resolveLocalDeliveryTarget(bootstrap, request, repoPaths)
    if (target.workItem.type === 'defect') {
      const analysis = job.steps.find((step) => step.key === 'analysis')
      if (analysis) {
        analysis.name = '缺陷分析'
        analysis.description = '识别缺陷复现条件、期望行为与影响模块'
      }
      const coding = job.steps.find((step) => step.key === 'coding')
      if (coding) coding.description = '按缺陷分析与修复方案实现代码变更和单元测试'
      job.steps = job.steps.filter((step) => step.key !== 'ldd')
    }
    let targetPath = target.localPath
    if (target.temporaryCheckout) {
      if (!target.repository.url || !target.branch) {
        throw new Error('临时检出需要在平台仓库配置 Git 地址和目标分支')
      }
      const gitUrl = new URL(target.repository.url)
      if (
        (gitUrl.protocol !== 'https:' && gitUrl.protocol !== 'http:') ||
        gitUrl.username ||
        gitUrl.password ||
        gitUrl.search ||
        gitUrl.hash
      ) {
        throw new Error('临时检出只接受不含内嵌凭据的 HTTP(S) Git 地址')
      }
      temporaryCheckoutRoot = mkdtempSync(join(tmpdir(), 'orbit-mac-delivery-'))
      targetPath = join(temporaryCheckoutRoot, 'checkout')
      setStep(job, 'checkout', 'running', `正在 ${gitUrl.host} 临时检出 ${target.repository.name ?? target.repository.id} · ${target.branch}`)
      const cloned = await runCommand(
        'git',
        ['clone', '--depth', '1', '--single-branch', '--branch', target.branch, gitUrl.href, targetPath],
        process.env,
        10 * 60_000,
      )
      if (cloned.exitCode !== 0) {
        throw new Error(`Git 临时检出失败：${commandFailureMessage(cloned)}；请确认本机 Git 登录态有仓库读取权限`)
      }
    }
    const checkout = await validateClientCheckout(job, targetPath, target.branch)
    job.localPath = checkout.checkout
    job.branch = checkout.branch
    setStep(job, 'analysis', 'running', DELIVERY_CODEX_PHASE_LOGS.analysis.running)
    job.stage = target.workItem.type === 'defect'
      ? 'Codex 正在执行缺陷分析与编码'
      : 'Codex 正在执行需求分析、业务 LDD 与编码'
    resetDeliveryCodexPhaseMarker(checkout.checkout, request.workItemId)
    let stopPhaseTracker: (() => void) | undefined

    const args = buildLocalDeliveryCommand({
      platformBaseUrl: config.platformBaseUrl,
      ...request,
      localPath: checkout.checkout,
      branch: checkout.branch,
    })
    let result: CommandResult
    try {
      result = await runCommand(
      standaloneDeliveryCliPath ? process.execPath : npmCommand,
      standaloneDeliveryCliPath
        ? [
            standaloneDeliveryCliPath,
            ...(args.indexOf('--') >= 0 ? args.slice(args.indexOf('--') + 1) : args),
          ]
        : args,
      localDeliveryEnvironment(
        config,
        job.commandId ?? job.id,
        screenshotPaths,
        deliveryBootstrapFile || undefined,
      ),
      deliveryTimeoutMs,
        (line) => {
          const executorStage = line.match(
            /LOCAL_DELIVERY_STAGE:(connectivity|codex|evidence|commit|push|writeback)/,
          )?.[1] as LocalDeliveryExecutionStage | undefined
          if (executorStage) {
            lastExecutorStage = executorStage
            advanceDeliveryExecutionStage(job, executorStage)
          }
          if (executorStage === 'codex' && !stopPhaseTracker) {
            stopPhaseTracker = startDeliveryCodexPhaseTracker(
              job,
              checkout.checkout,
              request.workItemId,
              localDeliveryEnvironment(config, job.commandId ?? job.id, screenshotPaths),
            )
          }
          if (executorStage && executorStage !== 'connectivity' && executorStage !== 'codex') {
            stopPhaseTracker?.()
            stopPhaseTracker = undefined
          }
          const phase = line.match(/LOCAL_DELIVERY_PHASE:(analysis|ldd|coding)/)?.[1] as
            | DeliveryCodexPhase
            | undefined
          if (phase) advanceDeliveryCodexPhase(job, phase)
        },
        {
          signal,
          onSpawn: (pid) => {
            if (pid) job.processId = pid
            job.lastActivityAt = new Date().toISOString()
            scheduleDeliveryProgress(job)
          },
        },
      )
    } finally {
      stopPhaseTracker?.()
    }
    if (signal.aborted) throw new Error('本机交付已由用户终止')
    if (result.exitCode !== 0) {
      let message = commandFailureMessage(result)
      if (!recordedFailurePipelineId(result)) {
        try {
          const fallbackId = await recordFailedDeliveryFallback(
            job,
            config,
            request,
            message,
            lastExecutorStage,
          )
          message = `${message}（本机代理已补录失败流水线 ${fallbackId}）`
        } catch (fallbackError) {
          message = `${message}\n本机代理补录失败流水线失败：${errorMessage(fallbackError)}`
        }
      }
      throw new Error(message)
    }

    const payload = parseJson(result.stdout)
    job.result = isRecord(payload) ? payload : { status: 'success' }
    const changedFiles = isRecord(payload) && Array.isArray(payload.changedFiles)
      ? payload.changedFiles.filter((file): file is string => typeof file === 'string')
      : []
    const evidence = isRecord(payload) && isRecord(payload.evidence) ? payload.evidence : {}
    const commit = isRecord(payload) && typeof payload.commit === 'string' ? payload.commit : ''
    const platformPipeline =
      isRecord(payload) && isRecord(payload.platformPipeline) ? payload.platformPipeline : undefined
    const feishuResolution =
      isRecord(payload) && isRecord(payload.feishuResolution) ? payload.feishuResolution : undefined
    setStep(job, 'analysis', 'success', DELIVERY_CODEX_PHASE_LOGS.analysis.success)
    setStep(job, 'ldd', 'success', DELIVERY_CODEX_PHASE_LOGS.ldd.success)
    setStep(
      job,
      'coding',
      'success',
      changedFiles.length > 0
        ? `业务编码完成，修改 ${changedFiles.length} 个代码文件`
        : '业务编码已完成',
    )
    const reportCount = ['designReport', 'integrationReport', 'testReport', 'buildReport', 'upgradeReport']
      .filter((key) => evidence[key] === true).length
    setStep(job, 'evidence', 'success', `已确认 ${changedFiles.length} 个代码变更、${reportCount} 份真实报告`)
    setStep(
      job,
      'commit',
      'success',
      commit ? `本地提交 ${commit.slice(0, 12)}` : '本地提交已记录',
    )
    if (
      !isRecord(platformPipeline) ||
      typeof platformPipeline.id !== 'string' ||
      !platformPipeline.id
    ) {
      throw new Error('本机执行已结束，但平台未返回流水线记录；本次交付不能标记为完成')
    }
    if (platformPipeline.status !== 'success') {
      throw new Error(
        `平台已记录流水线 ${platformPipeline.id}，但状态为 ${String(platformPipeline.status ?? 'unknown')}；本次交付不能标记为完成`,
      )
    }
    const feishuStateKey =
      feishuResolution && typeof feishuResolution.stateKey === 'string'
        ? feishuResolution.stateKey.toUpperCase()
        : ''
    const feishuResolved =
      feishuStateKey === 'RESOLVED' ||
      feishuStateKey === 'CLOSED' ||
      feishuResolution?.alreadyResolved === true
    const resolutionQueued =
      request.autoClose && platformPipeline.autoClose === true && !feishuResolved
    setStep(
      job,
      'writeback',
      'success',
      `平台流水线 ${platformPipeline.id}${
        feishuStateKey === 'CLOSED'
          ? '；飞书缺陷已处于已关闭状态'
          : feishuResolved
            ? '；飞书缺陷已解决'
            : resolutionQueued
              ? '；飞书缺陷已进入解决回写队列'
              : ''
      }`,
    )
    job.status = 'succeeded'
    job.stage = '本机交付完成'
  } catch (error) {
    let message = signal.aborted
      ? '本机交付已由用户终止；Codex 及其子进程已停止，未提交的代码变更保留在工作区'
      : errorMessage(error)
    if (temporaryCheckoutRoot) {
      message = message.split(temporaryCheckoutRoot).join('[Mac 临时工作区]')
    }
    markDeliveryFailure(job, message, lastExecutorStage)
    job.status = 'failed'
    job.error = message
  } finally {
    if (deliveryBootstrapDir) {
      try {
        rmSync(deliveryBootstrapDir, { recursive: true, force: true })
      } catch {
        // The per-user temp directory will be cleaned up by the OS if removal fails.
      }
    }
    if (temporaryCheckoutRoot) {
      let cleaned = false
      try {
        rmSync(temporaryCheckoutRoot, { recursive: true, force: true })
        cleaned = true
        const checkoutStep = job.steps.find((step) => step.key === 'checkout')
        if (checkoutStep?.status === 'success') {
          checkoutStep.log = `${checkoutStep.log ?? ''}；临时检出目录已清理`.slice(0, 2_000)
        }
      } catch (error) {
        const message = `临时检出目录清理失败：${errorMessage(error).split(temporaryCheckoutRoot).join('[Mac 临时工作区]')}`
        job.status = 'failed'
        job.error = [job.error, message].filter(Boolean).join('；')
        job.stage = message
      }
      if (cleaned) {
        job.localPath = 'Mac 临时工作区（任务结束后已清理）'
      }
    }
    job.finishedAt = new Date().toISOString()
  }
  scheduleDeliveryProgress(job)
}

function startLocalDelivery(input: unknown, commandId?: string): LocalDeliveryJob {
  if (deliveryJob?.status === 'running') {
    throw new Error('本机已有交付正在执行，请等待完成后再启动')
  }
  const raw = isRecord(input) ? input : {}
  const controller = new AbortController()
  const job: LocalDeliveryJob = {
    id: `delivery-${randomUUID()}`,
    commandId,
    status: 'running',
    stage: '准备本机交付',
    workItemId: text(raw.workItemId),
    repoId: text(raw.repoId),
    steps: createLocalDeliveryAgentSteps(),
    startedAt: new Date().toISOString(),
    lastActivityAt: new Date().toISOString(),
  }
  deliveryJob = job
  deliveryAbortController = controller
  let screenshotDir = ''
  try {
    const config = readConfig()
    if (!config) throw new Error('本机代理尚未绑定平台同步密钥')
    if (!resolveCodexBinary()) throw new Error(codexBinaryError())
    const raw = isRecord(input) ? { ...input } : {}
    const screenshots = parseDeliveryScreenshots(raw.screenshots)
    delete raw.screenshots
    const request = parseLocalDeliveryAgentRequest(raw)
    const screenshotPaths = screenshots.length > 0
      ? (() => {
          screenshotDir = mkdtempSync(join(tmpdir(), 'orbit-delivery-screenshots-'))
          try {
            return materializeDeliveryScreenshots(screenshotDir, screenshots)
          } catch (error) {
            rmSync(screenshotDir, { recursive: true, force: true })
            screenshotDir = ''
            throw error
          }
        })()
      : []
    job.workItemId = request.workItemId
    job.repoId = request.repoId
    void executeLocalDelivery(job, config, request, controller.signal, screenshotPaths).finally(
      () => {
        if (screenshotDir) rmSync(screenshotDir, { recursive: true, force: true })
        if (deliveryAbortController === controller) deliveryAbortController = null
      },
    )
  } catch (error) {
    if (screenshotDir) rmSync(screenshotDir, { recursive: true, force: true })
    if (deliveryAbortController === controller) deliveryAbortController = null
    const message = errorMessage(error)
    markDeliveryFailure(job, message)
    job.status = 'failed'
    job.error = message
    job.finishedAt = new Date().toISOString()
  }
  return job
}

function cancelLocalDelivery(input?: unknown): LocalDeliveryJob {
  if (!deliveryJob || deliveryJob.status !== 'running') {
    throw new Error('当前没有运行中的本机交付')
  }
  const requestedJobId = isRecord(input) ? text(input.jobId) : ''
  if (
    requestedJobId &&
    requestedJobId !== deliveryJob.id &&
    requestedJobId !== deliveryJob.commandId
  ) {
    throw new Error('指定任务不是当前运行中的本机交付')
  }
  if (!deliveryAbortController) {
    throw new Error('当前本机交付没有可终止的进程句柄，请重启本机代理后检查残留进程')
  }
  deliveryJob.stage = '正在终止本机 Codex 进程'
  deliveryJob.lastActivityAt = new Date().toISOString()
  scheduleDeliveryProgress(deliveryJob)
  deliveryAbortController.abort()
  return deliveryJobSummary(deliveryJob)
}

async function postAgentJson(
  config: FeishuAgentStoredConfig,
  path: string,
  body: unknown,
  timeout = 30_000,
): Promise<Response> {
  return fetch(`${config.platformBaseUrl}${path}`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${config.syncToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  })
}

async function reportDeliveryProgress(job: LocalDeliveryJob): Promise<void> {
  if (!job.commandId) return
  const config = readConfig()
  if (!config) return
  const response = await postAgentJson(
    config,
    `/api/integrations/feishu/agent/commands/${encodeURIComponent(job.commandId)}/progress`,
    { clientId: config.clientId, job: deliveryJobSummary(job) },
    10_000,
  )
  if (!response.ok) {
    throw new Error(`上报本机交付进度失败：${await responseMessage(response)}`)
  }
  if (lastDeliveryProgressError) lastDeliveryProgressError = ''
}

function scheduleDeliveryProgress(job: LocalDeliveryJob): void {
  if (!job.commandId) return
  deliveryProgressQueued = true
  if (deliveryProgressInFlight) return
  deliveryProgressInFlight = true
  void (async () => {
    try {
      while (deliveryProgressQueued) {
        deliveryProgressQueued = false
        await reportDeliveryProgress(job).catch((error) => {
          const message = errorMessage(error)
          if (message !== lastDeliveryProgressError) {
            console.error(message)
            lastDeliveryProgressError = message
          }
        })
      }
    } finally {
      deliveryProgressInFlight = false
    }
  })()
}

async function reportCommandResult(
  commandId: string,
  input: { result?: unknown; error?: string },
): Promise<void> {
  const config = readConfig()
  if (!config) return
  const response = await postAgentJson(
    config,
    `/api/integrations/feishu/agent/commands/${encodeURIComponent(commandId)}/result`,
    { clientId: config.clientId, ...input },
  )
  if (!response.ok) {
    throw new Error(`上报代理命令结果失败：${await responseMessage(response)}`)
  }
}

function configureRepoPaths(input: unknown): FeishuAgentPublicConfig {
  const config = readConfig()
  if (!config) throw new Error('本机代理尚未绑定平台同步密钥')
  if (!isRecord(input) || !isRecord(input.repoPaths)) {
    throw new Error('代理仓库路径配置格式不正确')
  }
  const paths = parseFeishuAgentRepoPaths(input.repoPaths, true)
  if (Object.keys(paths).length === 0) throw new Error('请配置至少一个本机仓库绝对路径')
  const next = { ...config, repoPaths: { ...config.repoPaths, ...paths } }
  writeConfig(next)
  return publicFeishuAgentConfig(next)
}

async function executeCommand(command: {
  id: string
  type:
    | 'login_start'
    | 'feishu_mcp_login_start'
    | 'sync'
    | 'rotate_token'
    | 'delivery_start'
    | 'configure_repo_paths'
    | 'build_job_read'
    | 'build_trigger'
    | 'build_status_read'
    | 'local_build_upload'
  payload?: unknown
}): Promise<void> {
  try {
    let result: unknown
    if (command.type === 'login_start') {
      result = { challenge: await startLogin() }
    } else if (command.type === 'feishu_mcp_login_start') {
      result = await loginFeishuMcp()
    } else if (command.type === 'sync') {
      result = await runSync()
    } else if (command.type === 'delivery_start') {
      result = { job: deliveryJobSummary(startLocalDelivery(command.payload, command.id)) }
    } else if (command.type === 'configure_repo_paths') {
      result = { config: configureRepoPaths(command.payload) }
    } else if (command.type === 'build_job_read') {
      result = { job: await readJenkinsJob(buildSpecFromCommandPayload(command.payload)) }
    } else if (command.type === 'build_trigger') {
      const payload = isRecord(command.payload) ? command.payload : {}
      result = {
        build: await triggerJenkinsJob(
          buildSpecFromCommandPayload(command.payload),
          payload.parameters,
        ),
      }
    } else if (command.type === 'build_status_read') {
      const payload = isRecord(command.payload) ? command.payload : {}
      result = {
        status: await readJenkinsBuildStatus(buildSpecFromCommandPayload(command.payload), {
          queueUrl: text(payload.queueUrl) || undefined,
          buildUrl: text(payload.buildUrl) || undefined,
        }),
      }
    } else if (command.type === 'local_build_upload') {
      const config = readConfig()
      if (!config) throw new Error('本机代理尚未绑定平台同步密钥')
      const raw = isRecord(command.payload) ? command.payload : {}
      const repoId = text(raw.repoId)
      const mappedLocalPath = repoId ? config.repoPaths[repoId] : ''
      result = {
        localBuild: await executeLocalProjectBuild(
          {
            ...raw,
            localPath: mappedLocalPath || raw.localPath,
          },
          {
            buildTimeoutMs: localBuildTimeoutMs,
            uploadTimeoutMs: deviceUploadTimeoutMs,
          },
        ),
      }
    } else {
      result = await rotateToken()
    }
    await reportCommandResult(command.id, { result })
    void sendHeartbeat()
  } catch (error) {
    const message = errorMessage(error)
    console.error(`代理命令执行失败（${command.type}）：${message}`)
    await reportCommandResult(command.id, { error: message }).catch((reportError) => {
      console.error(`代理命令结果上报失败：${errorMessage(reportError)}`)
    })
    void sendHeartbeat()
  } finally {
    activeCommandIds.delete(command.id)
  }
}

function buildSpecFromCommandPayload(value: unknown): JenkinsBuildSpec {
  if (!isRecord(value) || !isRecord(value.spec)) {
    throw new Error('编译命令缺少 Jenkins 执行凭据')
  }
  const spec = value.spec
  const accountId = text(spec.accountId)
  const jobUrl = text(spec.jobUrl)
  const username = text(spec.username)
  const secret = text(spec.secret)
  if (!accountId || !jobUrl || !username || !secret) {
    throw new Error('编译命令缺少完整的 Jenkins 执行凭据')
  }
  return { accountId, jobUrl, username, secret }
}

function runningCommandIds(): string[] {
  const ids = new Set(activeCommandIds)
  if (deliveryJob?.status === 'running' && deliveryJob.commandId) {
    ids.add(deliveryJob.commandId)
  }
  return [...ids]
}

function sendHeartbeat(): Promise<boolean> {
  if (heartbeatPromise) return heartbeatPromise
  heartbeatPromise = (async () => {
    const config = readConfig()
    if (!config) return false
    try {
      const response = await postAgentJson(
        config,
        '/api/integrations/feishu/agent/heartbeat',
        {
          clientId: config.clientId,
          clientName: config.clientName,
          machineName: hostname(),
          health: await currentHealth(),
          runningCommandIds: runningCommandIds(),
        },
      )
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}：${await responseMessage(response)}`)
      }
      lastHeartbeatAt = new Date().toISOString()
      if (lastHeartbeatError) {
        console.log('平台代理心跳已恢复')
        lastHeartbeatError = ''
      }
      const payload = (await response.json().catch(() => null)) as
        | { commands?: unknown }
        | null
      const commands = Array.isArray(payload?.commands) ? payload.commands : []
      for (const command of commands) {
        if (!isRecord(command)) continue
        const id = text(command.id)
        const type = text(command.type)
        if (
          !id ||
          (type !== 'login_start' &&
            type !== 'feishu_mcp_login_start' &&
            type !== 'sync' &&
            type !== 'rotate_token' &&
            type !== 'configure_repo_paths' &&
            type !== 'delivery_start' &&
            type !== 'build_job_read' &&
            type !== 'build_trigger' &&
            type !== 'build_status_read' &&
            type !== 'local_build_upload')
        ) {
          continue
        }
        if (deliveryJob?.commandId === id) {
          scheduleDeliveryProgress(deliveryJob)
          continue
        }
        if (activeCommandIds.has(id)) continue
        activeCommandIds.add(id)
        void executeCommand({ id, type, payload: command.payload })
      }
      return true
    } catch (error) {
      const message = describeFetchError(error)
      if (message !== lastHeartbeatError) {
        console.error(`平台代理心跳失败：${message}`)
        lastHeartbeatError = message
      }
      return false
    }
  })().finally(() => {
    heartbeatPromise = null
  })
  return heartbeatPromise
}

async function pollPendingLogin(): Promise<void> {
  if (!pendingLogin || loginPollInFlight) return
  loginPollInFlight = true
  try {
    const result = await pollLogin()
    if (!result.authenticated) return
    cachedAuth = null
    cachedAuthAt = 0
    console.log('飞书设备授权完成，开始首次全量同步')
    await runSync()
    console.log('首次全量同步完成')
  } catch (error) {
    console.error(`飞书授权轮询失败：${errorMessage(error)}`)
  } finally {
    loginPollInFlight = false
  }
}

async function responseMessage(response: Response): Promise<string> {
  const body = await response.text().catch(() => '')
  if (!body) return `HTTP ${response.status}`
  try {
    const payload = JSON.parse(body) as {
      error?: { message?: string }
      message?: string
    }
    return payload.error?.message || payload.message || body
  } catch {
    return body
  }
}

async function rotateToken(): Promise<unknown> {
  const config = readConfig()
  if (!config) throw new Error('本机同步代理尚未绑定平台同步密钥')
  const response = await fetch(
    `${config.platformBaseUrl}/api/integrations/feishu/sync-token/rotate`,
    {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${config.syncToken}`,
      },
      signal: AbortSignal.timeout(30_000),
    },
  )
  if (!response.ok) {
    throw new Error(`轮换平台同步密钥失败：${await responseMessage(response)}`)
  }
  const payload = (await response.json()) as { token?: unknown; status?: unknown }
  const token = text(payload.token)
  if (!token) throw new Error('平台未返回新的同步密钥')
  writeConfig({ ...config, syncToken: token })
  return payload.status ?? { configured: true, source: 'database' }
}

async function startLogin(): Promise<LoginChallenge> {
  const auth = await authStatus()
  if (!auth.available) {
    throw new Error('当前 Mac 未安装 Meegle CLI，请安装 @lark-project/meegle@1.0.27 后重新检测')
  }
  const result = await runCommand(
    meegleCommand,
    [
      'auth',
      'login',
      '--device-code',
      '--host',
      meegleHost,
      '--phase',
      'init',
      '--format',
      'json',
    ],
    process.env,
    30_000,
  )
  const payload = parseJson(result.stdout) ?? parseJson(result.stderr)
  if (result.exitCode !== 0 || !isRecord(payload)) {
    throw new Error(result.stderr.trim() || '无法发起飞书设备授权')
  }
  const clientId = text(payload.client_id)
  const deviceCode = text(payload.device_code)
  const userCode = text(payload.user_code)
  const verificationUri = text(payload.verification_uri)
  const verificationUriComplete = text(payload.verification_uri_complete) || verificationUri
  const expiresIn = Number(payload.expires_in) || 600
  if (!clientId || !deviceCode || !userCode || !verificationUriComplete) {
    throw new Error('飞书设备授权响应不完整')
  }
  pendingLogin = {
    clientId,
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete,
    expiresAt: Date.now() + expiresIn * 1000,
  }
  return {
    verificationUri,
    verificationUriComplete,
    userCode,
    expiresAt: pendingLogin.expiresAt,
  }
}

async function setupMeegleCli(): Promise<{
  installed: boolean
  status: Awaited<ReturnType<typeof authStatus>>
}> {
  if (meegleSetupInFlight) throw new Error('Meegle CLI 正在配置，请稍后重试')
  meegleSetupInFlight = true
  try {
    let status = await authStatus()
    let installed = false
    if (!status.available) {
      const install = await runCommand(
        npmCommand,
        ['install', '-g', '@lark-project/meegle@1.0.27'],
        process.env,
        5 * 60_000,
      )
      if (install.exitCode !== 0) {
        throw new Error(install.stderr.trim() || install.stdout.trim() || 'Meegle CLI 安装失败')
      }
      installed = true
    }

    const host = await runCommand(
      meegleCommand,
      ['config', 'set', 'host', meegleHost],
      process.env,
      30_000,
    )
    if (host.exitCode !== 0) {
      throw new Error(host.stderr.trim() || host.stdout.trim() || 'Meegle host 配置失败')
    }

    cachedAuth = null
    cachedAuthAt = 0
    cachedMeegleUser = null
    cachedMeegleUserAt = 0
    cachedMcpAuth = null
    cachedMcpAuthAt = 0
    status = await authStatus()
    if (!status.available) throw new Error('安装完成但代理尚未发现 Meegle CLI，请重新检测本机代理')
    await sendHeartbeat()
    return { installed, status }
  } finally {
    meegleSetupInFlight = false
  }
}

async function pollLogin(): Promise<{ authenticated: boolean; message?: string }> {
  if (!pendingLogin) throw new Error('没有待完成的飞书授权')
  if (Date.now() > pendingLogin.expiresAt) {
    pendingLogin = null
    throw new Error('飞书授权已过期，请重新发起')
  }
  const result = await runCommand(
    meegleCommand,
    [
      'auth',
      'login',
      '--device-code',
      '--host',
      meegleHost,
      '--phase',
      'poll',
      '--client-id',
      pendingLogin.clientId,
      '--device-code-value',
      pendingLogin.deviceCode,
      '--once',
      '--format',
      'json',
    ],
    process.env,
    30_000,
  )
  const payload = parseJson(result.stdout) ?? parseJson(result.stderr)
  const authenticated =
    result.exitCode === 0 && isRecord(payload) && payload.authenticated === true
  if (authenticated) {
    pendingLogin = null
    cachedAuth = null
    cachedAuthAt = 0
    cachedMeegleUser = null
    cachedMeegleUserAt = 0
    return { authenticated: true, message: '飞书授权完成' }
  }
  const message = isRecord(payload)
    ? text(payload.error_description) || text(payload.message) || text(payload.reason)
    : ''
  return {
    authenticated: false,
    message: message || '等待浏览器完成授权',
  }
}

function corsOrigin(request: IncomingMessage): string | undefined {
  const origin = text(request.headers.origin)
  return origin && allowedOrigins.has(origin) ? origin : undefined
}

function setCors(request: IncomingMessage, response: ServerResponse): boolean {
  const origin = corsOrigin(request)
  if (text(request.headers.origin) && !origin) return false
  if (origin) response.setHeader('access-control-allow-origin', origin)
  response.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS')
  response.setHeader('access-control-allow-headers', 'content-type')
  response.setHeader('access-control-allow-private-network', 'true')
  response.setHeader('vary', 'origin')
  response.setHeader('cache-control', 'no-store')
  response.setHeader('x-content-type-options', 'nosniff')
  return true
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.end(`${JSON.stringify(payload)}\n`)
}

function isLoopbackRequest(request: IncomingMessage): boolean {
  const address = request.socket.remoteAddress
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

async function readBody(
  request: IncomingMessage,
  maxBytes = 64 * 1024,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new Error('请求体过大')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  if (!isRecord(payload)) throw new Error('请求体必须是 JSON 对象')
  return payload
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (!setCors(request, response)) {
    sendJson(response, 403, {
      ok: false,
      error: 'origin_not_allowed',
      message: `页面来源 ${text(request.headers.origin)} 未获准访问本机代理，请加入 FEISHU_AGENT_ALLOWED_ORIGINS`,
    })
    return
  }
  if (request.method === 'OPTIONS') {
    response.statusCode = 204
    response.end()
    return
  }
  const path = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`).pathname
  if (path.startsWith('/delivery/') && !isLoopbackRequest(request)) {
    sendJson(response, 403, { ok: false, error: '本机交付接口仅允许本机页面访问' })
    return
  }
  if (request.method === 'GET' && path === '/identity') {
    sendJson(response, 200, { ok: true, ...localConnectionSnapshot() })
    return
  }
  if (request.method === 'POST' && path === '/reconnect') {
    const origin = text(request.headers.origin)
    if (!isLoopbackRequest(request) || !allowedOrigins.has(origin)) {
      sendJson(response, 403, { ok: false, error: '一键重连仅允许已授权的本机页面发起' })
      return
    }
    await readBody(request)
    if (!readConfig() || existsSync(pairingStatePath)) {
      await pollAgentPairing()
    }
    if (readConfig()) await sendHeartbeat()
    sendJson(response, 200, { ok: true, ...localConnectionSnapshot() })
    return
  }
  if (request.method === 'POST' && path === '/pairing/target') {
    const origin = text(request.headers.origin)
    if (!isLoopbackRequest(request) || !allowedOrigins.has(origin)) {
      sendJson(response, 403, { ok: false, error: '客户端登记目标只能由本机页面设置' })
      return
    }
    const body = await readBody(request)
    const platformBaseUrl = pairingPlatformUrl(body.platformBaseUrl)
    const pairing = readPendingAgentPairing(platformBaseUrl)
    void pollAgentPairing()
    sendJson(response, 202, {
      ok: true,
      clientId: pairing.clientId,
      clientName: pairing.clientName,
      platformBaseUrl: pairing.platformBaseUrl,
    })
    return
  }
  if (request.method === 'POST' && path === '/setup/meegle') {
    const origin = text(request.headers.origin)
    if (!isLoopbackRequest(request) || !allowedOrigins.has(origin)) {
      sendJson(response, 403, { ok: false, error: 'Meegle 快捷配置仅允许已授权的本机页面发起' })
      return
    }
    await readBody(request)
    const result = await setupMeegleCli()
    sendJson(response, 200, { ok: true, installed: result.installed, status: result.status })
    return
  }
  if (request.method === 'GET' && (path === '/health' || path === '/status')) {
    sendJson(response, 200, await currentHealth())
    return
  }
  if (request.method === 'POST' && path === '/delivery/start') {
    sendJson(response, 202, {
      ok: true,
      job: startLocalDelivery(await readBody(request, DELIVERY_SCREENSHOT_REQUEST_MAX_BYTES)),
    })
    return
  }
  if (request.method === 'POST' && path === '/delivery/cancel') {
    sendJson(response, 200, { ok: true, job: cancelLocalDelivery(await readBody(request)) })
    return
  }
  const deliveryStatusMatch = path.match(/^\/delivery\/status\/([^/]+)$/)
  if (request.method === 'GET' && deliveryStatusMatch) {
    const jobId = decodeURIComponent(deliveryStatusMatch[1])
    if (!deliveryJob || deliveryJob.id !== jobId) {
      sendJson(response, 404, { ok: false, error: '本机交付任务不存在或已过期' })
      return
    }
    sendJson(response, 200, { ok: true, job: deliveryJob })
    return
  }
  if (request.method === 'POST' && path === '/configure') {
    const config = validateFeishuAgentConfig(await readBody(request))
    const current = readConfig()
    writeConfig({
      ...config,
      clientId: config.clientId ?? current?.clientId,
      clientName: config.clientName ?? current?.clientName,
    })
    cachedAuth = null
    cachedAuthAt = 0
    void sendHeartbeat()
    sendJson(response, 200, { ok: true, config: publicFeishuAgentConfig(config) })
    return
  }
  if (request.method === 'POST' && path === '/repo-paths') {
    const current = readConfig()
    if (!current) {
      sendJson(response, 409, {
        ok: false,
        error: 'agent_not_configured',
        message: '本机代理尚未绑定平台同步密钥',
      })
      return
    }
    const body = await readBody(request)
    if (!isRecord(body.repoPaths)) {
      throw new Error('客户端仓库路径映射必须是 JSON 对象')
    }
    const repoPaths = parseFeishuAgentRepoPaths(body.repoPaths, true)
    const next = {
      ...current,
      repoPaths: { ...current.repoPaths, ...repoPaths },
    }
    writeConfig(next)
    void sendHeartbeat()
    sendJson(response, 200, { ok: true, config: publicFeishuAgentConfig(next) })
    return
  }
  if (request.method === 'POST' && path === '/login/start') {
    sendJson(response, 200, { ok: true, challenge: await startLogin() })
    return
  }
  if (request.method === 'POST' && path === '/login/poll') {
    sendJson(response, 200, { ok: true, ...(await pollLogin()) })
    return
  }
  if (request.method === 'POST' && path === '/sync') {
    sendJson(response, 200, { ok: true, summary: await runSync() })
    return
  }
  if (request.method === 'POST' && path === '/rotate-token') {
    sendJson(response, 200, { ok: true, status: await rotateToken() })
    return
  }
  sendJson(response, 404, { error: 'not_found' })
}

const server = createServer((request, response) => {
  void handle(request, response).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    sendJson(response, 400, { ok: false, error: message })
  })
})

server.listen(agentPort, agentHost, () => {
  console.log(`Orbit 飞书同步代理已启动：http://${agentHost}:${agentPort}`)
  console.log(`配置路径：${configPath}`)
  console.log(`允许的页面来源：${[...allowedOrigins].join(', ')}`)
  console.log(`平台代理心跳间隔：${heartbeatIntervalMs}ms`)
  console.log(`未绑定时将向平台 ${pairingPlatformBaseUrl} 申请客户端登记`)
  void clientRegistrationTick()
})

function clientRegistrationTick(): void {
  const config = readConfig()
  if (config) {
    void sendHeartbeat()
  }
  void pollAgentPairing()
}

const heartbeatTimer = setInterval(clientRegistrationTick, heartbeatIntervalMs)
const loginPollTimer = setInterval(() => void pollPendingLogin(), loginPollIntervalMs)

function shutdown(): void {
  clearInterval(heartbeatTimer)
  clearInterval(loginPollTimer)
  server.close(() => process.exit(0))
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
