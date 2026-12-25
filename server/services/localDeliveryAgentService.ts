import { readFileSync, rmSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { describeFetchError } from '../domain/network.js'
import { unprocessable } from '../domain/errors.js'

export const LOCAL_DELIVERY_CONTRACT_VERSION = 4

export type LocalDeliveryAgentStepStatus = 'pending' | 'running' | 'success' | 'failed'

export interface LocalDeliveryAgentStepDefinition {
  key: string
  name: string
  description: string
}

export interface LocalDeliveryAgentStep extends LocalDeliveryAgentStepDefinition {
  status: LocalDeliveryAgentStepStatus
  log?: string
  startedAt?: string
  finishedAt?: string
}

export const LOCAL_DELIVERY_AGENT_STEPS: readonly LocalDeliveryAgentStepDefinition[] = [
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
]

export function createLocalDeliveryAgentSteps(
  workItemType?: 'requirement' | 'defect',
): LocalDeliveryAgentStep[] {
  return LOCAL_DELIVERY_AGENT_STEPS
    .filter((step) => !(workItemType === 'defect' && step.key === 'ldd'))
    .map((step) => {
      if (workItemType !== 'defect') return { ...step, status: 'pending' as const }
      if (step.key === 'analysis') {
        return {
          ...step,
          name: '缺陷分析',
          description: '识别缺陷复现条件、期望行为与影响模块',
          status: 'pending' as const,
        }
      }
      if (step.key === 'coding') {
        return {
          ...step,
          description: '按缺陷分析与修复方案实现代码变更和单元测试',
          status: 'pending' as const,
        }
      }
      return { ...step, status: 'pending' as const }
    })
}

export function updateLocalDeliveryAgentStep(
  steps: LocalDeliveryAgentStep[],
  key: string,
  status: LocalDeliveryAgentStepStatus,
  log?: string,
): LocalDeliveryAgentStep | undefined {
  const step = steps.find((entry) => entry.key === key)
  if (!step) return undefined
  const now = new Date().toISOString()
  step.status = status
  if (status === 'running' && !step.startedAt) step.startedAt = now
  if (status === 'success' || status === 'failed') step.finishedAt = now
  if (log) step.log = log
  return step
}

export interface FetchJsonOptions {
  label?: string
  attempts?: number
  timeoutMs?: number
  init?: RequestInit
  onRetry?: (context: { attempt: number; attempts: number; error: string; delayMs: number }) => void
}

export { describeFetchError }

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function fetchJsonWithRetry<T>(
  url: string,
  options: FetchJsonOptions = {},
): Promise<T> {
  const label = options.label ?? '读取平台'
  const attempts = Math.max(1, options.attempts ?? 3)
  const timeoutMs = Math.max(1_000, options.timeoutMs ?? 15_000)
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...options.init,
        headers: { accept: 'application/json', ...options.init?.headers },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) {
        const body = (await response.text().catch(() => '')).trim().slice(0, 500)
        throw new Error(`${label}失败（HTTP ${response.status}）${body ? `：${body}` : ''}`)
      }
      try {
        return (await response.json()) as T
      } catch {
        throw new Error(`${label}失败：平台返回内容不是合法 JSON`)
      }
    } catch (error) {
      lastError = error
      if (attempt < attempts) {
        const delayMs = 700 * attempt
        options.onRetry?.({
          attempt,
          attempts,
          error: describeFetchError(error),
          delayMs,
        })
        await delay(delayMs)
      }
    }
  }
  throw new Error(`${label}失败：${describeFetchError(lastError)}`)
}

export function supportsLocalDeliveryContract(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const version = Number((value as Record<string, unknown>).deliveryContractVersion)
  return Number.isInteger(version) && version >= LOCAL_DELIVERY_CONTRACT_VERSION
}

export interface LocalDeliveryAgentRequest {
  workItemId: string
  repoId: string
  autoCommit: boolean
  pushAfterAcceptance: boolean
  runBuild: boolean
  autoClose: boolean
  temporaryCheckout?: boolean
}

export interface LocalDeliveryBootstrapRepository {
  id: string
  name?: string
  url?: string
  branch?: string
  localPath?: string
}

export interface LocalDeliveryBootstrapWorkItem {
  id: string
  type?: 'requirement' | 'defect'
  title?: string
  repoId?: string
  branch?: string
}

export interface LocalDeliveryBootstrap {
  repositories: LocalDeliveryBootstrapRepository[]
  workItems: LocalDeliveryBootstrapWorkItem[]
  deliveryContext?: unknown
}

export interface PreloadedLocalDeliveryBootstrap {
  repositories: Array<Record<string, unknown>>
  deliveryContext: Record<string, unknown> & {
    workItem: Record<string, unknown>
  }
}

export interface PreloadedDeliveryBootstrapDeps {
  readFile: (path: string) => string
  removeFile: (path: string) => void
  warn: (message: string) => void
}

export function parsePreloadedLocalDeliveryBootstrap(
  value: unknown,
): PreloadedLocalDeliveryBootstrap {
  if (!isRecord(value)) {
    throw new Error('本机代理预取的交付数据格式不正确')
  }
  if (!Array.isArray(value.repositories)) {
    throw new Error('本机代理预取的仓库配置格式不正确')
  }
  if (!isRecord(value.deliveryContext) || !isRecord(value.deliveryContext.workItem)) {
    throw new Error('本机代理预取的工作项数据格式不正确')
  }
  return {
    repositories: value.repositories.filter(isRecord),
    deliveryContext: value.deliveryContext as Record<string, unknown> & {
      workItem: Record<string, unknown>
    },
  }
}

export function loadPreloadedDeliveryBootstrap(
  env: NodeJS.ProcessEnv = process.env,
  deps: Partial<PreloadedDeliveryBootstrapDeps> = {},
): PreloadedLocalDeliveryBootstrap | undefined {
  const path = env.ORBIT_DELIVERY_BOOTSTRAP_FILE?.trim()
  delete env.ORBIT_DELIVERY_BOOTSTRAP_FILE
  if (!path) return undefined
  const readFile = deps.readFile ?? ((file: string) => readFileSync(file, 'utf8'))
  const removeFile = deps.removeFile ?? ((file: string) => rmSync(file, { force: true }))
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  try {
    return parsePreloadedLocalDeliveryBootstrap(JSON.parse(readFile(path)) as unknown)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    warn(`提示：本机代理预取的交付数据不可用（${reason}），将重新读取平台`)
    return undefined
  } finally {
    try {
      removeFile(path)
    } catch {
      // 代理会在交付结束后清理整个临时目录。
    }
  }
}

export interface LocalDeliveryTarget {
  workItem: LocalDeliveryBootstrapWorkItem
  repository: LocalDeliveryBootstrapRepository
  localPath: string
  branch?: string
  temporaryCheckout: boolean
}

export function localDeliveryBootstrapEndpoints(
  platformBaseUrl: string,
  workItemId: string,
): { repositories: string; workItem: string } {
  const baseUrl = platformBaseUrl.replace(/\/+$/, '')
  return {
    repositories: `${baseUrl}/api/repositories`,
    workItem: `${baseUrl}/api/work-items/${encodeURIComponent(workItemId)}/delivery-context`,
  }
}

export interface LocalDeliveryBranchResolution {
  branch: string
  configuredBranch?: string
  adapted: boolean
}

export interface LocalDeliveryCommandInput {
  platformBaseUrl: string
  workItemId: string
  repoId: string
  autoCommit: boolean
  pushAfterAcceptance: boolean
  runBuild: boolean
  autoClose: boolean
  localPath: string
  branch: string
}

export interface CodexExecArgsInput {
  checkout: string
  prompt: string
  lastMessagePath: string
  imagePaths: string[]
  mcpArgs: string[]
  ephemeral?: boolean
  sandbox?: 'workspace-write' | 'danger-full-access'
}

const REQUEST_KEYS = new Set([
  'workItemId',
  'repoId',
  'autoCommit',
  'pushAfterAcceptance',
  'runBuild',
  'autoClose',
  'temporaryCheckout',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function requiredIdentifier(value: unknown, label: string): string {
  const candidate = text(value)
  if (!candidate) throw unprocessable(`缺少${label}`)
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(candidate)) {
    throw unprocessable(`${label}格式不正确`)
  }
  return candidate
}

function booleanOption(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw unprocessable(`${label}必须是布尔值`)
  return value
}

export function parseLocalDeliveryAgentRequest(input: unknown): LocalDeliveryAgentRequest {
  if (!isRecord(input)) throw unprocessable('请求体必须是 JSON 对象')
  const unknownKeys = Object.keys(input).filter((key) => !REQUEST_KEYS.has(key))
  if (unknownKeys.length > 0) {
    throw unprocessable(`不支持交付参数：${unknownKeys.join(', ')}`)
  }

  const autoCommit = booleanOption(input.autoCommit, '自动提交', true)
  const pushAfterAcceptance = booleanOption(input.pushAfterAcceptance, '验收后推送', false)
  const temporaryCheckout = booleanOption(input.temporaryCheckout, '临时检出', false)
  if (pushAfterAcceptance && !autoCommit) {
    throw unprocessable('未启用自动提交时不能推送')
  }
  const autoClose = booleanOption(input.autoClose, '自动解决飞书缺陷', false)
  if (autoClose && !pushAfterAcceptance) {
    throw unprocessable('自动解决飞书缺陷需要启用提交后推送')
  }
  if (temporaryCheckout && (!autoCommit || !pushAfterAcceptance)) {
    throw unprocessable('临时检出必须启用自动提交和推送，避免清理工作区时丢失代码')
  }
  return {
    workItemId: requiredIdentifier(input.workItemId, '工作项'),
    repoId: requiredIdentifier(input.repoId, '代码仓库'),
    autoCommit,
    pushAfterAcceptance,
    runBuild: booleanOption(input.runBuild, '系统编译', true),
    autoClose,
    temporaryCheckout,
  }
}

export function resolveLocalDeliveryTarget(
  bootstrap: LocalDeliveryBootstrap,
  request: LocalDeliveryAgentRequest,
  repoPaths: Record<string, string> = {},
): LocalDeliveryTarget {
  const workItem = bootstrap.workItems.find((entry) => entry.id === request.workItemId)
  if (!workItem) throw new Error(`平台中不存在工作项 ${request.workItemId}`)
  const repository = bootstrap.repositories.find((entry) => entry.id === request.repoId)
  if (!repository) throw new Error(`平台中不存在代码仓库 ${request.repoId}`)

  const localPath = text(repoPaths[repository.id]) || text(repository.localPath)
  if (!localPath && !request.temporaryCheckout) {
    throw new Error(
      '该仓库尚未配置当前客户端的代码路径；请在平台仓库设置或本机代理 repoPaths 中配置绝对路径',
    )
  }
  if (localPath && !isAbsolute(localPath)) {
    throw new Error(`客户端代码路径必须是绝对路径：${localPath}`)
  }
  const branch = text(repository.branch) || text(workItem.branch)
  return {
    workItem,
    repository,
    localPath,
    branch: branch || undefined,
    temporaryCheckout: Boolean(request.temporaryCheckout),
  }
}

export function resolveLocalDeliveryBranch(
  actualBranch: unknown,
  configuredBranch?: unknown,
): LocalDeliveryBranchResolution {
  const branch = text(actualBranch)
  if (!branch) throw new Error('无法读取本地仓库当前分支')
  const configured = text(configuredBranch)
  return {
    branch,
    configuredBranch: configured || undefined,
    adapted: Boolean(configured && configured !== branch),
  }
}

export function buildLocalDeliveryCommand(input: LocalDeliveryCommandInput): string[] {
  if (!text(input.platformBaseUrl)) throw new Error('本机代理尚未绑定平台地址')
  if (!isAbsolute(input.localPath)) {
    throw new Error(`客户端代码路径必须是绝对路径：${input.localPath}`)
  }
  if (!text(input.branch)) throw new Error('目标分支不能为空')
  if (input.autoClose && !input.pushAfterAcceptance) {
    throw new Error('自动解决飞书缺陷需要启用提交后推送')
  }

  const args = [
    'run',
    'deliver:local',
    '--',
    '--api',
    input.platformBaseUrl,
    '--work-item',
    input.workItemId,
    '--repo',
    input.repoId,
    '--path',
    input.localPath,
    '--branch',
    input.branch,
    '--run',
  ]
  if (!input.autoCommit) args.push('--no-commit')
  else if (input.pushAfterAcceptance) {
    args.push('--push', '--yes')
    args.push(input.runBuild ? '--build' : '--no-build')
  }
  if (input.autoClose) args.push('--close')
  return args
}

export function buildCodexExecArgs(input: CodexExecArgsInput): string[] {
  if (!text(input.checkout)) throw new Error('Codex 工作目录不能为空')
  if (!text(input.prompt)) throw new Error('Codex 提示词不能为空')
  if (!text(input.lastMessagePath)) throw new Error('Codex 最后消息文件不能为空')
  return [
    'exec',
    ...(input.ephemeral ? ['--ephemeral'] : []),
    ...input.mcpArgs,
    '-C',
    input.checkout,
    '--skip-git-repo-check',
    '--sandbox',
    input.sandbox ?? 'workspace-write',
    '--output-last-message',
    input.lastMessagePath,
    ...input.imagePaths.flatMap((path) => ['--image', path]),
    '--',
    input.prompt,
  ]
}

export function classifyLocalDeliveryFailure(message: string): string {
  if (/契约|deliveryContractVersion/i.test(message)) return 'contract'
  if (
    /不支持交付参数|缺少工作项|缺少代码仓库|布尔值/.test(message)
  ) {
    return 'contract'
  }
  if (/没有检测到.*代码文件变更|仅生成说明或报告/.test(message)) {
    return 'coding'
  }
  if (/缺少 delivery-artifacts/.test(message)) {
    return 'evidence'
  }
  if (/未提交变更|工作区.*清理|尚未配置客户端代码路径/.test(message)) return 'checkout'
  if (/Codex 执行失败|No prompt provided|Reading prompt from stdin/i.test(message)) {
    return 'codex'
  }
  if (
    /HEAD 没有变化|创建本地交付提交失败|暂存交付变更|没有可提交的交付变更|推送失败|未启用自动提交|AICR.*审查|aicr-commit|未创建新的提交/.test(
      message,
    )
  ) {
    return 'commit'
  }
  if (/回写平台|平台未返回|平台已记录.*流水线|流水线记录/.test(message)) return 'writeback'
  if (/路径|分支|Git 工作区|工作区根目录|未解决的合并冲突|未合并路径/.test(message)) {
    return 'checkout'
  }
  if (
    /读取平台|尚未绑定平台|本机代理|fetch failed|HTTP|超时|timeout|ECONN|ENOTFOUND|EAI_AGAIN/i.test(
      message,
    )
  ) {
    return 'platform'
  }
  return 'codex'
}

export function deliveryTimeoutFailureMessage(stdout: string, timeoutMs: number): string {
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000))
  const stage = Array.from(
    stdout.matchAll(/LOCAL_DELIVERY_STAGE:(connectivity|codex|evidence|commit|push|writeback)/g),
  ).at(-1)?.[1]
  const suffix = '；代码变更可能仍保留在客户端工作区，请检查 delivery-artifacts 与 Codex 日志'
  if (stage === 'connectivity') {
    return `读取平台失败：本机交付执行超时（超过 ${minutes} 分钟），平台连接或仓库校验未完成${suffix}`
  }
  if (stage === 'commit') {
    return `创建本地交付提交失败：本机交付执行超时（超过 ${minutes} 分钟），/aicr-commit 未完成${suffix}`
  }
  if (stage === 'evidence') {
    return `检查交付证据失败：本机交付执行超时（超过 ${minutes} 分钟）${suffix}`
  }
  if (stage === 'push') {
    return `推送失败：本机交付执行超时（超过 ${minutes} 分钟）${suffix}`
  }
  if (stage === 'writeback') {
    return `回写平台超时（超过 ${minutes} 分钟）${suffix}`
  }
  return `Codex 执行失败：本机交付执行超时（超过 ${minutes} 分钟），需求分析/LDD/编码阶段未完成${suffix}`
}

const FAILED_STEP_STAGE_INDEX: Record<string, number> = {
  connectivity: 0,
  analysis: 0,
  ldd: 1,
  coding: 2,
  evidence: 3,
  commit: 4,
  writeback: 8,
}

const CONNECTIVITY_FAILURE_KEYS = new Set(['platform', 'contract', 'checkout'])
const CODEX_PHASE_KEYS = new Set(['analysis', 'ldd', 'coding'])

export function resolveLocalDeliveryFailureStep(
  message: string,
  runningStepKey?: string,
  executorStage?: string,
): string {
  if (executorStage === 'writeback') return 'writeback'
  if (executorStage === 'push' || executorStage === 'commit') return 'commit'
  if (executorStage === 'evidence') return 'evidence'
  if (executorStage === 'connectivity') return 'connectivity'
  const failedKey = classifyLocalDeliveryFailure(message)
  if (CONNECTIVITY_FAILURE_KEYS.has(failedKey)) return 'connectivity'
  if (failedKey !== 'codex') return failedKey
  if (runningStepKey && CODEX_PHASE_KEYS.has(runningStepKey)) return runningStepKey
  if (runningStepKey === 'connectivity' || runningStepKey === 'evidence') return runningStepKey
  return 'coding'
}

export function failedDeliveryStageIndex(message: string, failedStepKey: string): number {
  if (/没有检测到.*代码文件变更|仅生成说明或报告/.test(message)) return 2
  if (/design-report|缺少 delivery-artifacts 中的设计报告/.test(message)) return 1
  if (/integration-report|缺少 delivery-artifacts 中的集成报告/.test(message)) return 3
  return FAILED_STEP_STAGE_INDEX[failedStepKey] ?? 2
}

export interface FailedDeliveryPipelineInput {
  workItemId: string
  repoId: string
  deliveryJobId?: string
  branch?: string
  localPath?: string
  error: string
  failedStepKey: string
  autoCommit: boolean
  steps?: LocalDeliveryAgentStep[]
}

export function buildFailedDeliveryPipelinePayload(
  input: FailedDeliveryPipelineInput,
): Record<string, unknown> {
  const error = input.error.trim().slice(0, 4_000) || '本机交付失败，平台未收到客户端错误详情'
  const failedStageIndex = failedDeliveryStageIndex(error, input.failedStepKey)
  const stepStatus = (key: string): LocalDeliveryAgentStepStatus | undefined =>
    input.steps?.find((step) => step.key === key)?.status
  const stageResults: Array<{
    index: number
    status: LocalDeliveryAgentStepStatus
    log: string
  }> = Array.from({ length: 9 }, (_, index) => ({
    index,
    status: 'pending' as const,
    log: '本机代理兜底记录：未检测到该阶段真实证据',
  }))
  if (stepStatus('connectivity') === 'success' || stepStatus('analysis') === 'success') {
    stageResults[0] = {
      index: 0,
      status: 'success',
      log: '本机代理已读取工作项与仓库配置',
    }
  }
  if (stepStatus('ldd') === 'success') {
    stageResults[1] = {
      index: 1,
      status: 'success',
      log: 'Codex 已生成本次业务涉及的 LDD 与开发设计',
    }
  }
  if (stepStatus('coding') === 'success') {
    stageResults[2] = {
      index: 2,
      status: 'success',
      log: 'Codex 已完成业务编码，失败阶段由本机代理兜底记录',
    }
  }
  if (stepStatus('evidence') === 'success') {
    stageResults[3] = {
      index: 3,
      status: 'success',
      log: '本机代理已确认代码变更与交付报告',
    }
  }
  stageResults[failedStageIndex] = {
    index: failedStageIndex,
    status: 'failed',
    log: error,
  }
  return {
    ...(input.deliveryJobId ? { deliveryJobId: input.deliveryJobId } : {}),
    outcome: 'failed',
    workItemId: input.workItemId,
    repoId: input.repoId,
    ...(input.branch ? { branch: input.branch } : {}),
    ...(input.localPath ? { localPath: input.localPath } : {}),
    error,
    failedStageIndex,
    autoCommit: input.autoCommit,
    stageResults,
  }
}
