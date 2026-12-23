import type {
  FeishuAgentBridgeStatus,
  FeishuAgentCommand,
  FeishuClientAgentHealth,
  LocalDeliveryJob,
  LocalDeliveryStep,
  PipelineRun,
} from './types'
import type { DeliveryScreenshotUpload } from './deliveryContext'

const API_BASE = import.meta.env.VITE_API_BASE ?? '/api'
const LOCAL_AGENT_BASE = 'http://127.0.0.1:18787'

const LOCAL_DELIVERY_STEP_DEFINITIONS = [
  { key: 'connectivity', name: '连通性校验', description: '读取平台、校验契约并确认客户端仓库与分支' },
  { key: 'analysis', name: '需求分析', description: '识别需求意图、验收条件与影响模块' },
  { key: 'ldd', name: '业务 LDD', description: '生成或更新本次业务涉及的 LDD 设计' },
  { key: 'coding', name: '业务编码', description: '按 LDD 与设计实现代码变更和单元测试' },
  { key: 'evidence', name: '检查证据', description: '确认代码变更、设计报告与集成报告' },
  { key: 'commit', name: '提交推送', description: 'AICR 审查、本地提交并按授权推送' },
  {
    key: 'writeback',
    name: '回写并解决缺陷',
    description: '写入真实 commit 与阶段结果，并按授权将飞书缺陷流转为已解决',
  },
] as const

export interface LocalDeliveryStartInput {
  workItemId: string
  repoId: string
  autoCommit: boolean
  pushAfterAcceptance: boolean
  runBuild: boolean
  autoClose: boolean
  temporaryCheckout: boolean
}

export interface CloudDeliveryReadiness {
  available: boolean
  gitAvailable: boolean
  runnerAvailable: boolean
  codexAvailable: boolean
  allowedGitHostsConfigured: boolean
  platformUrlConfigured: boolean
  busy: boolean
  reason?: string
}

interface ApiResponse {
  ok?: boolean
  error?: string | { message?: string }
}

export interface LocalDeliveryAgentReadiness {
  online: boolean
  platformReady: boolean
  configured: boolean
  meegleAuthenticated: boolean
  codexAvailable: boolean
  platformBaseUrl?: string
  repoPaths: Record<string, string>
  error?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFeishuAgentBridgeStatus(value: unknown): value is FeishuAgentBridgeStatus {
  return (
    isRecord(value) &&
    typeof value.online === 'boolean' &&
    Array.isArray(value.clients)
  )
}

function isLocalAgentHealth(value: unknown): value is FeishuClientAgentHealth {
  return (
    isRecord(value) &&
    value.ok === true &&
    isRecord(value.config) &&
    isRecord(value.meegle)
  )
}

function apiErrorMessage(payload: ApiResponse | null, status: number): string {
  if (typeof payload?.error === 'string') return payload.error
  if (payload?.error?.message) return payload.error.message
  return `平台代理请求失败（HTTP ${status}）`
}

async function requestLocalAgent<T>(
  path: string,
  init?: RequestInit,
  timeoutMs = 10_000,
): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${LOCAL_AGENT_BASE}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...init?.headers,
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw new Error('无法连接本机代理，请确认代理正在运行且当前页面已获授权')
  }
  const payload = (await response.json().catch(() => null)) as
    | (T & { ok?: boolean; error?: string; message?: string })
    | null
  if (!response.ok || payload?.ok === false) {
    const detail = payload?.message || payload?.error
    throw new Error(
      detail ? `${detail}（HTTP ${response.status}）` : `本机代理请求失败（HTTP ${response.status}）`,
    )
  }
  return payload as T
}

async function assertLocalAgentScreenshotSupport(
  screenshots: DeliveryScreenshotUpload[],
): Promise<void> {
  let health: FeishuClientAgentHealth
  try {
    health = await requestLocalAgent<FeishuClientAgentHealth>('/health', undefined, 5_000)
  } catch {
    // 健康检查失败时继续发起交付，让真正的交付请求返回可诊断的错误。
    return
  }
  const capability = health.deliveryScreenshots
  if (!capability?.supported) {
    throw new Error('当前本机代理未提供截图接收能力，请更新并重启代理后重试')
  }
  if (screenshots.length > capability.maxCount) {
    throw new Error(`当前本机代理最多接收 ${capability.maxCount} 张截图，请减少后重试`)
  }
  const oversized = screenshots.find(
    (screenshot) => screenshot.sizeBytes > capability.maxScreenshotBytes,
  )
  if (oversized) {
    throw new Error(
      `截图 ${oversized.name} 超过 ${Math.floor(capability.maxScreenshotBytes / 1024)}KB，请压缩后重试`,
    )
  }
  const totalBytes = screenshots.reduce((total, screenshot) => total + screenshot.sizeBytes, 0)
  if (totalBytes > capability.maxTotalBytes) {
    throw new Error(
      `截图合计不能超过 ${Math.floor(capability.maxTotalBytes / 1024)}KB，请删除部分截图后重试`,
    )
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...init?.headers,
      },
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`无法读取平台代理状态：${detail}。请检查平台服务是否可访问`)
  }

  const payload = (await response.json().catch(() => null)) as
    | (T & ApiResponse)
    | null
  if (!response.ok || payload?.ok === false) {
    throw new Error(apiErrorMessage(payload, response.status))
  }
  if (payload === null) {
    throw new Error('平台返回了空响应，请刷新页面后重试')
  }
  return payload as T
}

function isDeliveryJob(value: unknown): value is LocalDeliveryJob {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    (value.status === 'running' || value.status === 'succeeded' || value.status === 'failed') &&
    Array.isArray(value.steps)
  )
}

function jobFromCommand(command: FeishuAgentCommand | undefined): LocalDeliveryJob | undefined {
  if (!isRecord(command?.result)) return undefined
  return isDeliveryJob(command.result.job) ? command.result.job : undefined
}

function jobFromHealth(
  status: FeishuAgentBridgeStatus,
  commandId: string,
): LocalDeliveryJob | undefined {
  const job = status.health?.delivery
  if (!isDeliveryJob(job)) return undefined
  return job.commandId === commandId || job.id === commandId ? job : undefined
}

function queuedSteps(command: FeishuAgentCommand): LocalDeliveryStep[] {
  const startedAt = command.createdAt
  return LOCAL_DELIVERY_STEP_DEFINITIONS.map((step) => ({
    ...step,
    status: step.key === 'connectivity' ? 'running' : 'pending',
    log:
      step.key === 'connectivity'
        ? command.status === 'pending'
          ? '任务已下发，等待本机代理领取'
          : '本机代理已领取任务，等待执行状态回传'
        : undefined,
    startedAt: step.key === 'connectivity' ? startedAt : undefined,
  }))
}

function queuedJobFromCommand(
  command: FeishuAgentCommand,
  input: LocalDeliveryStartInput,
): LocalDeliveryJob {
  const job = jobFromCommand(command)
  if (job) return job
  return {
    id: command.id,
    commandId: command.id,
    status: 'running',
    stage: command.status === 'pending' ? '等待本机代理领取' : '本机代理已领取',
    workItemId: input.workItemId,
    repoId: input.repoId,
    startedAt: command.createdAt,
    steps: queuedSteps(command),
  }
}

export function createPendingLocalDeliveryJob(
  input: LocalDeliveryStartInput,
): LocalDeliveryJob {
  const startedAt = new Date().toISOString()
  return {
    id: `pending-${Date.now()}`,
    status: 'running',
    stage: '正在下发到本机代理',
    workItemId: input.workItemId,
    repoId: input.repoId,
    startedAt,
    steps: LOCAL_DELIVERY_STEP_DEFINITIONS.map((step) => ({
      ...step,
      status: step.key === 'connectivity' ? 'running' : 'pending',
      log:
        step.key === 'connectivity'
          ? '正在通过平台命令队列下发给本机代理'
          : undefined,
      startedAt: step.key === 'connectivity' ? startedAt : undefined,
    })),
  }
}

export function markLocalDeliveryStartFailed(
  job: LocalDeliveryJob,
  message: string,
): LocalDeliveryJob {
  const finishedAt = new Date().toISOString()
  const steps = (job.steps ?? []).map((step) => ({ ...step }))
  const failed =
    steps.find((step) => step.status === 'running') ??
    steps.find((step) => step.status === 'pending')
  if (failed) {
    failed.status = 'failed'
    failed.finishedAt = finishedAt
    failed.log = message
  }
  return {
    ...job,
    status: 'failed',
    stage: failed ? `本机交付失败：${failed.name}` : '本机交付启动失败',
    error: message,
    finishedAt,
    steps,
  }
}

export async function startLocalDelivery(
  input: LocalDeliveryStartInput,
  clientId: string,
): Promise<LocalDeliveryJob> {
  const command = await request<FeishuAgentCommand>('/integrations/feishu/agent/commands', {
    method: 'POST',
    body: JSON.stringify({ type: 'delivery_start', payload: input, clientId }),
  })
  if (!command.id) throw new Error('平台未返回本机交付命令')
  return queuedJobFromCommand(command, input)
}

export async function startLocalDeliveryOnAgent(
  input: LocalDeliveryStartInput,
  screenshots: DeliveryScreenshotUpload[],
): Promise<LocalDeliveryJob> {
  if (screenshots.length > 0) await assertLocalAgentScreenshotSupport(screenshots)
  let payload: { ok: true; job: LocalDeliveryJob }
  try {
    payload = await requestLocalAgent<{ ok: true; job: LocalDeliveryJob }>(
      '/delivery/start',
      {
        method: 'POST',
        body: JSON.stringify({ ...input, ...(screenshots.length > 0 ? { screenshots } : {}) }),
      },
      60_000,
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (screenshots.length > 0 && /不支持交付参数|not_found|404/.test(message)) {
      throw new Error('当前本机代理不支持截图交付，请更新并重启代理后重试')
    }
    if (screenshots.length > 0 && /请求体过大/.test(message)) {
      throw new Error(`本机代理拒绝接收截图：${message}；请减少截图数量或压缩后重试`)
    }
    throw error
  }
  if (!payload.job?.id) throw new Error('本机代理未返回交付任务')
  return payload.job
}

export function getCloudDeliveryReadiness(): Promise<CloudDeliveryReadiness> {
  return request<CloudDeliveryReadiness>('/deliveries/cloud/readiness')
}

export function startCloudDelivery(input: LocalDeliveryStartInput): Promise<LocalDeliveryJob> {
  return request<LocalDeliveryJob>('/deliveries/cloud', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export async function waitForCloudDelivery(
  jobId: string,
  onUpdate: (job: LocalDeliveryJob) => void,
  timeoutMs = 60 * 60_000,
  signal?: AbortSignal,
): Promise<LocalDeliveryJob> {
  const deadline = Date.now() + timeoutMs
  let consecutiveErrors = 0
  throwIfAborted(signal)
  while (Date.now() < deadline) {
    await delay(1_500, signal)
    throwIfAborted(signal)
    let job: LocalDeliveryJob
    try {
      job = await request<LocalDeliveryJob>(`/deliveries/cloud/${encodeURIComponent(jobId)}`)
      consecutiveErrors = 0
    } catch (error) {
      consecutiveErrors += 1
      if (consecutiveErrors < 5) continue
      throw error
    }
    throwIfAborted(signal)
    onUpdate(job)
    if (job.status === 'succeeded') return job
    if (job.status === 'failed') throw new Error(job.error || '服务器临时交付执行失败')
  }
  throw new Error('服务器临时交付执行超时，请检查平台服务端日志与 Codex 配置')
}

export async function probeLocalDeliveryAgent(
  clientId?: string,
): Promise<LocalDeliveryAgentReadiness> {
  if (!clientId) {
    return {
      online: false,
      platformReady: false,
      configured: false,
      meegleAuthenticated: false,
      codexAvailable: false,
      repoPaths: {},
      error: '请先选择执行客户端',
    }
  }
  const query = `?clientId=${encodeURIComponent(clientId)}`
  const [statusResult, platformResult, localHealthResult] = await Promise.allSettled([
    request<unknown>(`/integrations/feishu/agent/status${query}`),
    request<unknown>('/health'),
    requestLocalAgent<unknown>('/health', undefined, 5_000),
  ])
  const status =
    statusResult.status === 'fulfilled' && isFeishuAgentBridgeStatus(statusResult.value)
      ? statusResult.value
      : undefined
  const platform =
    platformResult.status === 'fulfilled' && isRecord(platformResult.value)
      ? platformResult.value
      : undefined
  const localHealth =
    localHealthResult.status === 'fulfilled' && isLocalAgentHealth(localHealthResult.value)
      ? localHealthResult.value
      : undefined
  const localClientId =
    typeof localHealth?.config.clientId === 'string'
      ? localHealth.config.clientId.trim()
      : undefined
  const localClientMatches = Boolean(localClientId && localClientId === clientId)
  const health = localClientMatches ? localHealth : status?.health
  const platformReady = Number(platform?.deliveryContractVersion) >= 4
  const runtimeError =
    !localClientMatches && statusResult.status === 'rejected'
      ? statusResult.reason
      : undefined
  const error = !platformReady
    ? '平台服务端仍是旧版本，请部署新服务端后重试'
    : localClientMatches || status?.online
      ? undefined
      : runtimeError instanceof Error
        ? runtimeError.message
        : '本机代理心跳已超过 90 秒未上报'
  return {
    online: localClientMatches || Boolean(status?.online),
    platformReady,
    configured: Boolean(health?.config?.configured),
    meegleAuthenticated: Boolean(health?.meegle?.authenticated),
    codexAvailable: Boolean(health?.codex?.available),
    platformBaseUrl: health?.config?.platformBaseUrl,
    repoPaths: health?.config?.repoPaths ?? {},
    error,
  }
}

export async function waitForLocalDelivery(
  commandId: string,
  clientId: string,
  onUpdate: (job: LocalDeliveryJob) => void,
  timeoutMs = 210 * 60_000,
  signal?: AbortSignal,
): Promise<LocalDeliveryJob> {
  const deadline = Date.now() + timeoutMs
  let consecutiveErrors = 0
  throwIfAborted(signal)
  while (Date.now() < deadline) {
    await delay(1_500, signal)
    throwIfAborted(signal)
    let status: FeishuAgentBridgeStatus
    try {
      const query = `?clientId=${encodeURIComponent(clientId)}`
      status = await request<FeishuAgentBridgeStatus>(
        `/integrations/feishu/agent/status${query}`,
      )
      consecutiveErrors = 0
    } catch (error) {
      consecutiveErrors += 1
      if (consecutiveErrors < 5) continue
      throw error
    }
    throwIfAborted(signal)

    const command = status.commands.find((entry) => entry.id === commandId)
    const job = jobFromCommand(command) ?? jobFromHealth(status, commandId)
    if (job) {
      onUpdate(job)
      if (job.status === 'succeeded') return job
      if (job.status === 'failed') {
        throw Object.assign(new Error(job.error || 'Mac 本机交付执行失败'), {
          localDeliveryJob: job,
        })
      }
      continue
    }
    if (command?.status === 'failed') {
      throw new Error(command.error || '本机代理执行交付命令失败')
    }
    if (command?.status === 'succeeded') {
      throw new Error('本机代理已接受命令，但没有返回交付任务状态')
    }
  }
  throw new Error('本机交付执行超时，请检查客户端代理与 Codex 日志')
}

export async function waitForLocalDeliveryOnAgent(
  jobId: string,
  onUpdate: (job: LocalDeliveryJob) => void,
  timeoutMs = 210 * 60_000,
  signal?: AbortSignal,
): Promise<LocalDeliveryJob> {
  const deadline = Date.now() + timeoutMs
  let consecutiveErrors = 0
  throwIfAborted(signal)
  while (Date.now() < deadline) {
    await delay(1_500, signal)
    throwIfAborted(signal)
    let health: FeishuClientAgentHealth
    try {
      health = await requestLocalAgent<FeishuClientAgentHealth>('/health')
      consecutiveErrors = 0
    } catch (error) {
      consecutiveErrors += 1
      if (consecutiveErrors < 5) continue
      throw error
    }
    throwIfAborted(signal)
    const job = health.delivery
    if (!job || job.id !== jobId) continue
    onUpdate(job)
    if (job.status === 'succeeded') return job
    if (job.status === 'failed') {
      throw Object.assign(new Error(job.error || 'Mac 本机交付执行失败'), {
        localDeliveryJob: job,
      })
    }
  }
  throw new Error('本机交付执行超时，请检查客户端代理与 Codex 日志')
}

function abortError(): Error {
  const error = new Error('已停止等待本机交付状态')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const onAbort = () => {
      window.clearTimeout(timer)
      reject(abortError())
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function pipelineFromDeliveryResult(result: unknown): PipelineRun | undefined {
  if (!isRecord(result)) return undefined
  const candidate = result.platformPipeline
  if (
    !isRecord(candidate) ||
    typeof candidate.id !== 'string' ||
    typeof candidate.workItemId !== 'string' ||
    typeof candidate.status !== 'string'
  ) {
    return undefined
  }
  return candidate as unknown as PipelineRun
}
