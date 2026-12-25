import 'dotenv/config'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { codexBinaryError, resolveCodexBinary } from '../services/codexBinaryService.js'
import {
  buildFeishuMcpCodexArgs,
  feishuMcpRequired,
  resolveFeishuMcpRuntime,
} from '../services/feishuMcpService.js'
import {
  buildMeegleMcpCodexArgs,
  meegleMcpRequired,
  resolveMeegleMcpRuntime,
} from '../services/meegleMcpService.js'
import { buildLocalSkillInstruction } from '../../src/skillInstruction'
import {
  MAX_DELIVERY_SCREENSHOTS,
  MAX_DELIVERY_SCREENSHOT_BYTES,
  defectResolutionIssue,
  requirementDeliveryContextIssue,
} from '../../src/deliveryContext'
import { describeFetchError } from '../domain/network.js'
import { configurePlatformHttpClient } from '../domain/platformHttp.js'
import {
  deliveryCodeFiles,
  normalizeDeliveryPath,
} from '../services/localDeliveryEvidence.js'
import { resetDeliveryCodexPhaseMarker } from '../services/localDeliveryPhase.js'
import {
  buildDeliveryCommitPrompt,
  clearStaleGitIndexLock,
  committedDeliveryFiles,
  deliveryCommitMessageFor,
  forbiddenDeliveryCommitFiles,
  planDeliveryCommitFiles,
  validateDeliveryCommit,
} from '../services/localDeliveryCommitService.js'
import { loadDeliveryFeishuContext } from '../services/deliveryFeishuContext.js'
import { adaptCodexImages } from '../services/imageAdaptation.js'
import { adaptCodexVideos } from '../services/videoAdaptation.js'
import {
  cleanupDeliveryWorkspaceArtifacts,
  cleanupGeneratedDeliveryFiles,
  isolatePreexistingDeliveryChanges,
  restorePreexistingDeliveryChanges,
  unmergedDeliveryFiles,
  type DeliveryWorktreeIsolation,
} from '../services/localDeliveryWorkspace.js'
import {
  buildCodexExecArgs,
  fetchJsonWithRetry,
  loadPreloadedDeliveryBootstrap,
  resolveLocalDeliveryBranch,
  supportsLocalDeliveryContract,
} from '../services/localDeliveryAgentService.js'
import {
  deliveryBuildFailureOutcome,
  type DeliveryBuildOutcome,
} from '../services/deliveryBuildService.js'
import { resolveMeegleDefect } from '../services/meegleResolutionService.js'
import {
  appendSkillLogs,
  applyCommitSkillOutcome,
  parseOrbitSkillEvents,
} from '../services/localDeliverySkillLogService.js'
import {
  buildDefectResolutionPrompt,
  readDefectResolutionArtifact,
} from '../services/defectResolutionArtifact.js'
import type { DefectResolution, PipelineSkillLog, Repository, WorkItem } from '../../src/types'

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

const codexTimeoutMs = positiveInteger(
  process.env.LOCAL_DELIVERY_CODEX_TIMEOUT_MS,
  150 * 60_000,
)
const commitTimeoutMs = positiveInteger(
  process.env.LOCAL_DELIVERY_COMMIT_TIMEOUT_MS,
  30 * 60_000,
)
const resolutionTimeoutMs = positiveInteger(
  process.env.LOCAL_DELIVERY_RESOLUTION_TIMEOUT_MS,
  10 * 60_000,
)

// 保证本进程的所有平台请求（含失败流水线回写）都使用受信 CA 与较宽松的连接超时。
configurePlatformHttpClient()

function writeDeliveryLog(
  path: string,
  stdout: string | null | undefined,
  stderr: string | null | undefined,
): void {
  try {
    const content = `[stdout]\n${stdout ?? ''}\n[stderr]\n${stderr ?? ''}\n`
    writeFileSync(path, content.slice(-2_000_000), 'utf8')
  } catch {
    // Logging must not change the delivery outcome.
  }
}

function appendParsedSkillLogs(
  logs: PipelineSkillLog[],
  stdout: string | null | undefined,
  stderr: string | null | undefined,
): void {
  const merged = appendSkillLogs(logs, parseOrbitSkillEvents(stdout, stderr))
  logs.splice(0, logs.length, ...merged)
}

function setCommitSkillOutcome(
  logs: PipelineSkillLog[],
  outcome: 'success' | 'failed' | 'skipped',
  options: {
    evidence?: string
    detail?: string
    startedAt?: string
    finishedAt?: string
  } = {},
): void {
  const merged = applyCommitSkillOutcome(logs, outcome, options)
  logs.splice(0, logs.length, ...merged)
}

function lastCodexPhase(output: string): 'analysis' | 'ldd' | 'coding' | undefined {
  return Array.from(
    output.matchAll(/LOCAL_DELIVERY_PHASE:(analysis|ldd|coding)/g),
  ).at(-1)?.[1] as 'analysis' | 'ldd' | 'coding' | undefined
}

interface WorkItemDeliveryContextData {
  workItem: WorkItem
  requirementBreakdown?: string
  designReference?: string
  defectNote?: string
  defectResolution?: DefectResolution
  feishuWriteback?: 'direct' | 'cli'
}

interface LocalDeliveryArgs {
  api: string
  workItem: string
  repo?: string
  path?: string
  branch?: string
  run: boolean
  commitOnly: boolean
  push: boolean
  build: boolean
  noCommit: boolean
  close: boolean
  yes: boolean
  help: boolean
}

interface GitResult {
  status: number
  stdout: string
  stderr: string
}

interface DeliveryEvidence {
  changedFiles: string[]
  designReport: boolean
  integrationReport: boolean
  testReport: boolean
  buildReport: boolean
  upgradeReport: boolean
}

interface DeliveryStageResult {
  index: number
  status: 'success' | 'pending' | 'failed'
  log: string
}

interface DeliveryReportInput {
  title: string
  summary: string
  content: string
}

const gitCredentialEnvironment: NodeJS.ProcessEnv = {}
for (const key of [
  'GIT_ASKPASS',
  'GIT_TERMINAL_PROMPT',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_KEY_0',
  'GIT_CONFIG_VALUE_0',
  'ORBIT_GIT_ALLOWED_HOST',
  'ORBIT_GIT_USERNAME',
  'ORBIT_GIT_PASSWORD',
]) {
  if (process.env[key] !== undefined) gitCredentialEnvironment[key] = process.env[key]
  delete process.env[key]
}
const platformSyncToken = process.env.PLATFORM_SYNC_TOKEN?.trim() ?? ''
delete process.env.PLATFORM_SYNC_TOKEN
const reportedDeliveryPath = process.env.ORBIT_DELIVERY_REPORTED_PATH?.trim() ?? ''
delete process.env.ORBIT_DELIVERY_REPORTED_PATH
const expectedRemoteUrl = process.env.ORBIT_DELIVERY_EXPECTED_REMOTE_URL?.trim() ?? ''
delete process.env.ORBIT_DELIVERY_EXPECTED_REMOTE_URL
const ephemeralCodex = process.env.ORBIT_CODEX_EPHEMERAL === 'true'
delete process.env.ORBIT_CODEX_EPHEMERAL
interface DeliveryAttemptContext {
  api: string
  args: LocalDeliveryArgs
  item: WorkItem
  repository: Repository
  branch: string
  localPath: string
  autoCommit: boolean
  artifactDir?: string
  evidence?: DeliveryEvidence
  stageResults?: DeliveryStageResult[]
  reports?: ReturnType<typeof deliveryReports>
  commit?: string
  stagedFileCount?: number
  excludedFiles?: ReturnType<typeof planDeliveryCommitFiles>['excludedFiles']
  defectResolution?: DefectResolution
  failureRecorded?: boolean
  workspaceIsolation?: DeliveryWorktreeIsolation
  skillLogs: PipelineSkillLog[]
}

function usage(): string {
  return `Orbit client-local delivery

Usage:
  npm run deliver:local -- --work-item REQ-1137 [options]

Options:
  --api <url>          Platform base URL (default: PLATFORM_BASE_URL or https://127.0.0.1:8787)
  --work-item <id>     Work item ID, for example REQ-1137
  --repo <id>          Repository ID (default: work item repo)
  --path <dir>         Client checkout path (default: repository localPath)
  --branch <name>      Platform default branch (local checkout branch wins when different)
  --run                Start Codex in the client checkout after generating the prompt
  --commit-only        Skip coding Codex and resume /aicr-commit on existing changes
  --no-commit          Stage validated code, record success, and leave it uncommitted
  --push               Push the resulting commit after Codex succeeds (requires confirmation)
  --build              Trigger the build system configured for the repository (default)
  --no-build           Skip system build for this delivery
  --close              Resolve the linked Feishu defect after delivery is recorded
  --yes                Skip the --push confirmation
  --help               Show this help

The script only reads platform work-item metadata. Code editing and tests run in a
first Codex pass; the runner then starts a second Codex pass that executes the
repository /aicr-commit skill (staged AICR review + local commit). Only --push
writes the resulting commit to origin. Use --commit-only to resume a timed-out
delivery and commit existing verified changes without rerunning coding.`
}

function parseArgs(argv: string[]): LocalDeliveryArgs {
  const args: LocalDeliveryArgs = {
    api: process.env.PLATFORM_BASE_URL?.trim() || 'https://127.0.0.1:8787',
    workItem: '',
    run: false,
    commitOnly: false,
    push: false,
    build: true,
    noCommit: false,
    close: false,
    yes: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (!next || next.startsWith('--')) throw new Error(`${flag} 需要参数值`)
      index += 1
      return next
    }
    if (flag === '--api') args.api = value().replace(/\/api\/?$/, '').replace(/\/$/, '')
    else if (flag === '--work-item') args.workItem = value()
    else if (flag === '--repo') args.repo = value()
    else if (flag === '--path') args.path = value()
    else if (flag === '--branch') args.branch = value()
    else if (flag === '--run') args.run = true
    else if (flag === '--commit-only') {
      args.commitOnly = true
      args.run = true
    }
    else if (flag === '--no-commit') args.noCommit = true
    else if (flag === '--push') args.push = true
    else if (flag === '--build') args.build = true
    else if (flag === '--no-build') args.build = false
    else if (flag === '--close') args.close = true
    else if (flag === '--yes') args.yes = true
    else if (flag === '--help' || flag === '-h') args.help = true
    else throw new Error(`未知参数：${flag}`)
  }
  return args
}

function platformHeaders(): Record<string, string> {
  return platformSyncToken ? { authorization: `Bearer ${platformSyncToken}` } : {}
}

function stagedDeliveryScreenshotPaths(): string[] {
  const raw = process.env.ORBIT_DELIVERY_SCREENSHOTS?.trim()
  delete process.env.ORBIT_DELIVERY_SCREENSHOTS
  if (!raw) return []
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('本机暂存截图清单不是合法 JSON')
  }
  if (!Array.isArray(value)) throw new Error('本机暂存截图清单必须是数组')
  if (value.length > MAX_DELIVERY_SCREENSHOTS) {
    throw new Error(`设计截图最多上传 ${MAX_DELIVERY_SCREENSHOTS} 张`)
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || !isAbsolute(entry)) {
      throw new Error(`第 ${index + 1} 张本机暂存截图路径不合法`)
    }
    if (!existsSync(entry) || !statSync(entry).isFile()) {
      throw new Error(`第 ${index + 1} 张本机暂存截图不存在`)
    }
    const size = statSync(entry).size
    if (size <= 0 || size > MAX_DELIVERY_SCREENSHOT_BYTES) {
      throw new Error(`第 ${index + 1} 张本机暂存截图大小超出限制`)
    }
    return entry
  })
}

function deliveryJobId(): string | undefined {
  const value = process.env.ORBIT_DELIVERY_JOB_ID?.trim()
  return value ? value.slice(0, 200) : undefined
}

function git(cwd: string, args: string[]): GitResult {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...gitCredentialEnvironment },
  })
  if (result.error) throw result.error
  return {
    status: result.status ?? 1,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  }
}

function requireGit(cwd: string, args: string[], operation: string): string {
  const result = git(cwd, args)
  if (result.status !== 0) {
    throw new Error(`${operation}失败：${result.stderr || result.stdout || `退出码 ${result.status}`}`)
  }
  return result.stdout
}

function validateCheckout(localPath: string, configuredBranch?: string) {
  if (!isAbsolute(localPath)) throw new Error(`客户端代码路径必须是绝对路径：${localPath}`)
  if (!existsSync(localPath) || !statSync(localPath).isDirectory()) {
    throw new Error(`客户端代码路径不存在或不是目录：${localPath}`)
  }
  const checkout = realpathSync(localPath)
  const topLevel = realpathSync(requireGit(checkout, ['rev-parse', '--show-toplevel'], '读取 Git 工作区'))
  if (topLevel !== checkout) {
    throw new Error(`客户端代码路径不是 Git 工作区根目录：${localPath}`)
  }
  const unmerged = unmergedDeliveryFiles(checkout)
  if (unmerged.length > 0) {
    throw new Error(
      `客户端仓库存在未解决的合并冲突，不能开始本地交付：${unmerged.slice(0, 8).join(', ')}`,
    )
  }
  const currentBranch = requireGit(checkout, ['symbolic-ref', '--short', 'HEAD'], '读取本地分支')
  const resolved = resolveLocalDeliveryBranch(currentBranch, configuredBranch)
  if (resolved.adapted) {
    console.warn(
      `提示：本地仓库当前分支为 ${resolved.branch}，与平台配置分支 ${resolved.configuredBranch} 不一致，已按本机实际分支 ${resolved.branch} 执行`,
    )
  }
  const dirty = Boolean(requireGit(checkout, ['status', '--porcelain'], '检查本地变更'))
  const head = requireGit(checkout, ['rev-parse', 'HEAD'], '读取本地提交')
  const remote = git(checkout, ['remote', 'get-url', 'origin'])
  return {
    checkout,
    branch: resolved.branch,
    configuredBranch: resolved.configuredBranch,
    dirty,
    head,
    remote: remote.stdout,
  }
}

interface PreloadedDeliveryBootstrap {
  repositories: Repository[]
  context: WorkItemDeliveryContextData
}

function preloadedDeliveryBootstrap(): PreloadedDeliveryBootstrap | undefined {
  const bootstrap = loadPreloadedDeliveryBootstrap()
  if (!bootstrap) return undefined
  return {
    repositories: bootstrap.repositories as unknown as Repository[],
    context: bootstrap.deliveryContext as unknown as WorkItemDeliveryContextData,
  }
}

async function fetchRepositories(api: string): Promise<Repository[]> {
  const health = await fetchJsonWithRetry<unknown>(`${api}/api/health`, {
    label: '读取平台版本',
    attempts: 3,
    timeoutMs: 12_000,
  })
  if (!supportsLocalDeliveryContract(health)) {
    throw new Error(
      '平台服务端尚未部署真实交付契约，无法保证代码变更、提交和阶段证据；请先升级服务器后重试',
    )
  }
  const repositories = await fetchJsonWithRetry<unknown>(
    `${api}/api/repositories`,
    {
      label: '读取平台仓库配置',
      attempts: 2,
      timeoutMs: 15_000,
      init: { headers: platformHeaders() },
    },
  )
  if (!Array.isArray(repositories)) throw new Error('平台返回的仓库数据格式不正确')
  return repositories as Repository[]
}

async function fetchDeliveryContext(
  api: string,
  workItemId: string,
): Promise<WorkItemDeliveryContextData> {
  return fetchJsonWithRetry<WorkItemDeliveryContextData>(
    `${api}/api/work-items/${encodeURIComponent(workItemId)}/delivery-context`,
    {
      label: '读取需求拆解、设计稿与截图',
      attempts: 2,
      timeoutMs: 20_000,
      init: { headers: platformHeaders() },
    },
  )
}

function artifactEvidence(artifactDir: string): DeliveryEvidence {
  const hasContent = (path: string): boolean => {
    try {
      return existsSync(path) && statSync(path).isFile() && statSync(path).size > 0
    } catch {
      return false
    }
  }
  return {
    changedFiles: [],
    designReport: hasContent(join(artifactDir, 'design-report.md')),
    integrationReport: hasContent(join(artifactDir, 'integration-report.md')),
    testReport: hasContent(join(artifactDir, 'test-report.md')),
    buildReport:
      hasContent(join(artifactDir, 'build-report.md')) ||
      hasContent(join(artifactDir, 'build.log')),
    upgradeReport:
      hasContent(join(artifactDir, 'upgrade-report.md')) ||
      hasContent(join(artifactDir, 'upgrade.log')),
  }
}

function explicitDeliveryBlocker(
  artifactDir: string,
  lastMessagePath: string,
  generatedAfter: number,
): string | undefined {
  const candidates = [
    { label: 'Codex 编码结果', path: lastMessagePath },
    { label: '集成报告', path: join(artifactDir, 'integration-report.md') },
    { label: '测试报告', path: join(artifactDir, 'test-report.md') },
    { label: '独立审查', path: join(artifactDir, 'review.md') },
  ]
  const blockerPatterns = [
    /\bblocked and not ready for acceptance\b/i,
    /\bnot ready for acceptance\b/i,
    /\bdelivery (?:is )?blocked\b/i,
    /交付状态为阻塞/,
    /需求验收阻塞/,
    /不能按完整需求交付签收/,
    /审查结论为\s*\**BLOCKED\**/i,
  ]

  for (const candidate of candidates) {
    let content: string
    try {
      if (statSync(candidate.path).mtimeMs < generatedAfter) continue
      content = readFileSync(candidate.path, 'utf8')
    } catch {
      continue
    }
    const line = content
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .find((entry) => blockerPatterns.some((pattern) => pattern.test(entry)))
    if (line) return `${candidate.label}明确报告未达到验收：${line.slice(0, 400)}`
  }
  return undefined
}

function workTreeFiles(checkout: string): string[] {
  const tracked = requireGit(
    checkout,
    ['diff', 'HEAD', '--name-only', '-z'],
    '读取工作区变更',
  )
  const untracked = requireGit(
    checkout,
    ['ls-files', '--others', '--exclude-standard', '-z'],
    '读取未跟踪文件',
  )
  return [...new Set(
    `${tracked}\0${untracked}`
      .split('\0')
      .map(normalizeDeliveryPath)
      .filter(Boolean),
  )]
}

function stageDeliveryCommitFiles(
  checkout: string,
  artifactDir: string,
  workItemId: string,
): { stagedFiles: string[]; excludedFiles: ReturnType<typeof planDeliveryCommitFiles>['excludedFiles'] } {
  const plan = planDeliveryCommitFiles(checkout, workTreeFiles(checkout), { workItemId })
  if (plan.allowedFiles.length === 0) {
    throw new Error(
      '没有符合项目提交规则的编码文件；LDD/设计文档仅作交付证据，不参与提交',
    )
  }
  if (deliveryCodeFiles(plan.allowedFiles).length === 0) {
    throw new Error('允许提交的文件中没有非 Markdown 代码文件')
  }

  const reset = git(checkout, ['reset', '--mixed', 'HEAD'])
  if (reset.status !== 0) {
    throw new Error(`重置暂存区失败：${reset.stderr || reset.stdout || `退出码 ${reset.status}`}`)
  }
  for (let index = 0; index < plan.allowedFiles.length; index += 60) {
    const batch = plan.allowedFiles.slice(index, index + 60)
    const added = git(checkout, ['add', '--', ...batch])
    if (added.status !== 0) {
      throw new Error(`按项目规则暂存文件失败：${added.stderr || added.stdout || `退出码 ${added.status}`}`)
    }
  }

  const stagedFiles = requireGit(
    checkout,
    ['diff', '--cached', '--name-only', '-z'],
    '读取已暂存文件',
  )
    .split('\0')
    .map(normalizeDeliveryPath)
    .filter(Boolean)
  const allowed = new Set(plan.allowedFiles)
  const unexpected = stagedFiles.filter((file) => !allowed.has(file))
  const missing = plan.allowedFiles.filter((file) => !stagedFiles.includes(file))
  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(
      `暂存结果与项目允许清单不一致：${
        unexpected.length > 0 ? `多余 ${unexpected.slice(0, 8).join(', ')}` : ''
      }${unexpected.length > 0 && missing.length > 0 ? '；' : ''}${
        missing.length > 0 ? `缺少 ${missing.slice(0, 8).join(', ')}` : ''
      }`,
    )
  }
  const forbidden = forbiddenDeliveryCommitFiles(stagedFiles)
  if (forbidden.length > 0) {
    throw new Error(`暂存区包含禁止提交的敏感文件：${forbidden.slice(0, 8).join(', ')}`)
  }

  const report = [
    '# 交付提交暂存报告',
    '',
    `允许并已暂存 ${stagedFiles.length} 个文件：`,
    ...stagedFiles.map((file) => `- ${file}`),
    '',
    `按项目规则排除 ${plan.excludedFiles.length} 个文件：`,
    ...plan.excludedFiles.map((file) => `- ${file.path}（${file.reason}）`),
    '',
  ].join('\n')
  writeFileSync(join(artifactDir, 'commit-staging-report.md'), report, 'utf8')
  console.log(
    `已按项目规则暂存 ${stagedFiles.length} 个文件${
      plan.excludedFiles.length > 0 ? `，排除 ${plan.excludedFiles.length} 个受限文件` : ''
    }`,
  )
  return { stagedFiles, excludedFiles: plan.excludedFiles }
}

function commitDeliveredChanges(input: {
  checkout: string
  branch: string
  item: WorkItem
  codexCommand: string
  mcpArgs: string[]
  artifactDir: string
  skillLogs: PipelineSkillLog[]
}): { head: string; excludedFiles: ReturnType<typeof planDeliveryCommitFiles>['excludedFiles'] } {
  const expectedMessage = deliveryCommitMessageFor(input.item)
  const previousHead = requireGit(input.checkout, ['rev-parse', 'HEAD'], '读取提交前 HEAD')
  const lastMessagePath = join(input.artifactDir, 'codex-commit-last-message.md')
  console.log('LOCAL_DELIVERY_STAGE:commit')
  if (clearStaleGitIndexLock(input.checkout)) {
    console.log('已清理陈旧的 Git 索引锁')
  }
  const staged = stageDeliveryCommitFiles(input.checkout, input.artifactDir, input.item.id)
  const prompt = buildDeliveryCommitPrompt({
    checkout: input.checkout,
    branch: input.branch,
    item: input.item,
    commitMessage: expectedMessage,
    stagedFiles: staged.stagedFiles,
  })
  const commitStartedAt = new Date().toISOString()
  const result = spawnSync(
    input.codexCommand,
    buildCodexExecArgs({
      checkout: input.checkout,
      prompt,
      lastMessagePath,
      imagePaths: [],
      mcpArgs: input.mcpArgs,
      sandbox: 'danger-full-access',
    }),
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: commitTimeoutMs,
      killSignal: 'SIGKILL',
    },
  )
  writeDeliveryLog(join(input.artifactDir, 'codex-commit.log'), result.stdout, result.stderr)
  appendParsedSkillLogs(input.skillLogs, result.stdout, result.stderr)
  if (result.error) {
    const failedAt = new Date().toISOString()
    if ((result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
      const message = `创建本地交付提交失败：/aicr-commit 超过 ${Math.round(commitTimeoutMs / 60_000)} 分钟未完成`
      setCommitSkillOutcome(input.skillLogs, 'failed', {
        detail: message,
        startedAt: commitStartedAt,
        finishedAt: failedAt,
      })
      throw new Error(message)
    }
    setCommitSkillOutcome(input.skillLogs, 'failed', {
      detail: `创建本地交付提交失败：${result.error.message}`,
      startedAt: commitStartedAt,
      finishedAt: failedAt,
    })
    throw result.error
  }
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim().slice(-4_000)
    const message =
      `创建本地交付提交失败：/aicr-commit 执行失败，退出码 ${result.status ?? 1}${
        detail ? `：${detail}` : ''
      }`
    setCommitSkillOutcome(input.skillLogs, 'failed', {
      detail: message,
      startedAt: commitStartedAt,
      finishedAt: new Date().toISOString(),
    })
    throw new Error(message)
  }
  let head: string
  let files: string[]
  let message: string
  try {
    head = requireGit(input.checkout, ['rev-parse', 'HEAD'], '读取交付提交')
    files = committedDeliveryFiles(input.checkout)
    message = requireGit(input.checkout, ['log', '-1', '--format=%B'], '读取交付提交信息')
    validateDeliveryCommit({
      previousHead,
      head,
      message,
      files,
      expectedMessage,
      allowedFiles: staged.stagedFiles,
    })
  } catch (error) {
    const detail = `创建本地交付提交失败：${error instanceof Error ? error.message : String(error)}`
    setCommitSkillOutcome(input.skillLogs, 'failed', {
      detail,
      startedAt: commitStartedAt,
      finishedAt: new Date().toISOString(),
    })
    throw new Error(detail)
  }
  setCommitSkillOutcome(input.skillLogs, 'success', {
    evidence: `commit ${head}`,
    detail: `已通过 AICR 审查并创建本地提交 ${head}`,
    startedAt: commitStartedAt,
    finishedAt: new Date().toISOString(),
  })
  return { head, excludedFiles: staged.excludedFiles }
}

function ensureDefectResolutionBeforeCommit(input: {
  checkout: string
  artifactDir: string
  item: WorkItem
  codexCommand: string
  skillLogs: PipelineSkillLog[]
}): DefectResolution {
  const resolutionPath = join(input.artifactDir, 'feishu-resolution.md')
  let previousError: string | undefined
  try {
    const existing = readDefectResolutionArtifact(resolutionPath)
    if (existing) return existing
  } catch (error) {
    previousError = error instanceof Error ? error.message : String(error)
    console.warn(`已有飞书缺陷解决信息不完整，将重新生成：${previousError}`)
  }

  const promptPath = join(input.artifactDir, 'codex-resolution-prompt.md')
  const lastMessagePath = join(input.artifactDir, 'codex-resolution-last-message.md')
  const logPath = join(input.artifactDir, 'codex-resolution.log')
  const prompt = buildDefectResolutionPrompt({
    checkout: input.checkout,
    artifactDir: input.artifactDir,
    workItem: input.item,
  })
  writeFileSync(promptPath, `${prompt}\n`, 'utf8')
  console.log('正在生成并校验飞书缺陷解决信息，完成前不会提交或推送代码')
  const result = spawnSync(
    input.codexCommand,
    buildCodexExecArgs({
      checkout: input.checkout,
      prompt,
      lastMessagePath,
      imagePaths: [],
      mcpArgs: [],
      sandbox: 'danger-full-access',
    }),
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      timeout: resolutionTimeoutMs,
      killSignal: 'SIGKILL',
    },
  )
  writeDeliveryLog(logPath, result.stdout, result.stderr)
  appendParsedSkillLogs(input.skillLogs, result.stdout, result.stderr)
  if (result.error) {
    if ((result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
      throw new Error(
        `生成飞书缺陷解决信息失败：超过 ${Math.round(resolutionTimeoutMs / 60_000)} 分钟未完成`,
      )
    }
    throw result.error
  }
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ''}\n${result.stdout ?? ''}`.trim().slice(-4_000)
    throw new Error(
      `生成飞书缺陷解决信息失败：Codex 退出码 ${result.status ?? 1}${
        detail ? `：${detail}` : ''
      }`,
    )
  }

  const resolution = readDefectResolutionArtifact(resolutionPath)
  const issue = defectResolutionIssue(resolution)
  if (issue) {
    throw new Error(
      `${issue}；Codex 未生成有效的 delivery-artifacts/${input.item.id}/feishu-resolution.md${
        previousError ? `（原文件问题：${previousError}）` : ''
      }`,
    )
  }
  return resolution!
}

function cleanupAttemptArtifacts(attempt: DeliveryAttemptContext, label: string): void {
  if (!attempt.artifactDir || !attempt.localPath) return
  try {
    const cleaned = cleanupDeliveryWorkspaceArtifacts(
      attempt.localPath,
      attempt.item.id,
      attempt.excludedFiles ?? [],
      attempt.workspaceIsolation?.preexistingFiles ?? [],
    )
    if (cleaned.cleanedFiles.length > 0 || cleaned.artifactDirectoryRemoved) {
      const parts = [
        cleaned.cleanedFiles.length > 0 ? `${cleaned.cleanedFiles.length} 个生成文件` : '',
        cleaned.artifactDirectoryRemoved ? `delivery-artifacts/${attempt.item.id}` : '',
      ].filter(Boolean)
      console.log(`${label}，已清理 ${parts.join('、') || '交付临时文件'}`)
    }
  } catch (error) {
    console.warn(
      `LOCAL_DELIVERY_CLEANUP_WARNING: ${label}后清理失败：${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
}

function restoreDeliveryWorkspace(
  context: DeliveryAttemptContext,
): { restored: boolean; warning?: string } {
  const result = restorePreexistingDeliveryChanges(context.workspaceIsolation)
  if (result.warning) {
    console.warn(`LOCAL_DELIVERY_WORKSPACE_WARNING: ${result.warning}`)
    if (context.artifactDir) {
      try {
        writeFileSync(
          join(context.artifactDir, 'workspace-recovery.md'),
          [
            '# 客户端原有未提交代码恢复说明',
            '',
            result.warning,
            '',
            `Git stash：${context.workspaceIsolation?.stashHash ?? '未知'}`,
            '',
            '原有文件：',
            ...(context.workspaceIsolation?.preexistingFiles ?? []).map((file) => `- ${file}`),
            '',
            '交付前的代码仍保存在上述 Git stash 中。为避免覆盖本次交付改动，runner 没有自动应用有重复路径的 stash；核对后再手工恢复需要的文件。',
            '',
          ].join('\n'),
          'utf8',
        )
      } catch {
        // Recovery reporting must not change the delivery outcome.
      }
    }
  }
  if (result.restored) console.log('已恢复交付前保存的客户端未提交代码')
  return result
}

function assertExpectedRemote(checkout: string): void {
  if (!expectedRemoteUrl) return
  const expected = new URL(expectedRemoteUrl)
  const remotes = [
    requireGit(checkout, ['remote', 'get-url', 'origin'], '读取 origin 远端'),
    requireGit(checkout, ['remote', 'get-url', '--push', 'origin'], '读取 origin 推送地址'),
  ]
  for (const remote of remotes) {
    let actual: URL
    try {
      actual = new URL(remote)
    } catch {
      throw new Error('临时仓库 origin 地址已改变，已停止推送')
    }
    if (
      actual.protocol !== 'https:' ||
      actual.username ||
      actual.password ||
      actual.search ||
      actual.hash ||
      actual.host.toLowerCase() !== expected.host.toLowerCase() ||
      actual.pathname.replace(/\/+$/, '') !== expected.pathname.replace(/\/+$/, '')
    ) {
      throw new Error('临时仓库 origin 地址已改变，已停止推送')
    }
  }
}

function readReportFile(path: string, title: string): DeliveryReportInput | undefined {
  if (!existsSync(path)) return undefined
  const content = readFileSync(path, 'utf8').trim().slice(0, 256 * 1024)
  if (!content) return undefined
  const summaryLine = content
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line && !line.startsWith('```'))
  return {
    title,
    summary: (summaryLine || `${title}已由 Codex 实际生成`).slice(0, 500),
    content,
  }
}

function deliveryReports(artifactDir: string): {
  design?: DeliveryReportInput
  integration?: DeliveryReportInput
  artifacts: Array<DeliveryReportInput & { kind: string }>
} {
  const optionalArtifact = (
    kind: string,
    title: string,
    files: string[],
  ): (DeliveryReportInput & { kind: string }) | undefined => {
    for (const file of files) {
      const report = readReportFile(join(artifactDir, file), title)
      if (report) return { ...report, kind }
    }
    return undefined
  }
  const artifacts = [
    optionalArtifact('test', '自动化测试报告', ['test-report.md']),
    optionalArtifact('build', '编译报告', ['build-report.md', 'build.log']),
    optionalArtifact('upgrade', '设备升级报告', ['upgrade-report.md', 'upgrade.log']),
    optionalArtifact('staging', '交付提交暂存报告', ['commit-staging-report.md']),
    optionalArtifact('feishu-context', '飞书缺陷上下文与截图清单', ['feishu-context.md']),
    optionalArtifact('feishu-resolution', '飞书缺陷解决报告', ['feishu-resolution.md']),
    optionalArtifact('codex-summary', 'Codex 编码结果', ['codex-last-message.md']),
    optionalArtifact('codex-log', 'Codex 编码日志', ['codex.log']),
    optionalArtifact('aicr-log', 'AICR 提交日志', ['codex-commit.log']),
    optionalArtifact('workspace-recovery', '客户端工作区恢复说明', ['workspace-recovery.md']),
  ].filter((entry): entry is DeliveryReportInput & { kind: string } => Boolean(entry))
  return {
    design: readReportFile(join(artifactDir, 'design-report.md'), '开发设计报告'),
    integration: readReportFile(join(artifactDir, 'integration-report.md'), '集成报告'),
    artifacts,
  }
}

function deliveryStageResults(
  evidence: DeliveryEvidence,
  autoCommit: boolean,
  itemType: WorkItem['type'],
  stagedFileCount = 0,
): DeliveryStageResult[] {
  const changed = evidence.changedFiles.length
  const isDefect = itemType === 'defect'
  return [
    {
      index: 0,
      status: 'success',
      log: isDefect
        ? 'Codex 已实际读取缺陷、检查代码并完成缺陷分析'
        : 'Codex 已实际读取需求、检查代码并完成需求分析',
    },
    {
      index: 1,
      status: isDefect || evidence.designReport ? 'success' : 'pending',
      log: isDefect
        ? '缺陷修复无需业务 LDD，已跳过设计阶段'
        : evidence.designReport
          ? '已生成 delivery-artifacts/<work-item>/design-report.md（含业务 LDD 路径与设计决策）'
          : '未检测到 design-report.md，不能标记设计报告与业务 LDD 完成',
    },
    {
      index: 2,
      status: changed > 0 ? 'success' : 'failed',
      log: `Codex 实际完成${isDefect ? '缺陷修复' : '业务编码'}，修改代码文件 ${changed} 个：${evidence.changedFiles.slice(0, 8).join(', ') || '无'}`,
    },
    {
      index: 3,
      status:
        changed > 0 &&
        (isDefect || evidence.designReport) &&
        evidence.integrationReport
          ? 'success'
          : 'failed',
      log:
        changed === 0
          ? '未检测到业务代码变更，交付证据不完整'
          : !isDefect && !evidence.designReport
            ? '未检测到 design-report.md，不能标记设计报告与业务 LDD 完成'
            : !evidence.integrationReport
              ? '未检测到 integration-report.md，不能标记集成验证完成'
              : '已生成 delivery-artifacts/<work-item>/integration-report.md',
    },
    {
      index: 4,
      status: autoCommit || stagedFileCount > 0 ? 'success' : 'pending',
      log: autoCommit
        ? '已按 /aicr-commit 完成暂存区 AICR 审查并创建本地提交'
        : stagedFileCount > 0
          ? `已将 ${stagedFileCount} 个交付文件加入 Git 暂存区；按设置未创建提交，代码等待人工确认`
          : '未启用自动提交，代码保留在工作区',
    },
    {
      index: 5,
      status: evidence.buildReport ? 'success' : 'pending',
      log: evidence.buildReport
        ? '检测到真实构建证据文件'
        : '未检测到 build-report.md 或 build.log，本阶段未执行',
    },
    {
      index: 6,
      status: evidence.upgradeReport ? 'success' : 'pending',
      log: evidence.upgradeReport
        ? '检测到真实设备升级证据文件'
        : '未检测到 upgrade-report.md 或 upgrade.log，本阶段未执行',
    },
    {
      index: 7,
      status: evidence.testReport ? 'success' : 'pending',
      log: evidence.testReport
        ? '检测到 test-report.md，自动化测试有实际证据'
        : '未检测到 test-report.md，本阶段未执行',
    },
    {
      index: 8,
      status: evidence.testReport ? 'success' : 'pending',
      log: evidence.testReport
        ? '测试报告已归档'
        : '没有真实测试报告，未生成测试归档',
    },
  ]
}

async function recordPlatformDelivery(
  api: string,
  args: LocalDeliveryArgs,
  item: WorkItem,
  repository: Repository,
  checkout: string,
  commit: string | undefined,
  branch: string,
  evidence: DeliveryEvidence,
  stageResults: DeliveryStageResult[],
  reports: ReturnType<typeof deliveryReports>,
  workspaceWarning?: string,
  feishuResolution?: Record<string, unknown>,
  defectResolution?: DefectResolution,
  skillLogs: PipelineSkillLog[] = [],
): Promise<unknown> {
  let payload: {
    id?: unknown
    clientExecuted?: unknown
    stages?: unknown
  } | null
  try {
    payload = await fetchJsonWithRetry<{
      id?: unknown
      clientExecuted?: unknown
      stages?: unknown
    }>(`${api}/api/pipelines/local`, {
      label: '回写平台交付结果',
      attempts: 4,
      timeoutMs: 20_000,
      init: {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...platformHeaders(),
        },
        body: JSON.stringify({
          ...(deliveryJobId() ? { deliveryJobId: deliveryJobId() } : {}),
          outcome: 'success',
          workItemId: item.id,
          repoId: repository.id,
          branch,
          localPath: reportedDeliveryPath || checkout,
          ...(commit ? { commit } : {}),
          autoCommit: !args.noCommit,
          autoClose: args.close && item.type === 'defect' && args.push,
          pushed: args.push,
          summary: `${
            args.noCommit
              ? `客户端本地交付完成，代码已暂存等待人工确认；本次未创建提交`
              : args.push
              ? `客户端本地交付完成，提交已推送至 origin/${branch}`
              : '客户端本地交付完成，提交保留在本地'
          }${
            args.close && item.type === 'defect' && args.push
              ? feishuResolution
                ? feishuResolution.stateKey === 'CLOSED'
                  ? '；飞书缺陷已处于已关闭状态，已补写解决信息'
                  : feishuResolution.alreadyResolved === true
                    ? '；飞书缺陷已处于已解决状态，已补写解决信息'
                    : '；飞书缺陷已流转到已解决并写入解决信息'
                : '；飞书缺陷已进入解决回写队列'
              : ''
          }${workspaceWarning ? `；${workspaceWarning}` : ''}`,
          ...(defectResolution ? { defectResolution } : {}),
          stageResults,
          reports,
          skillLogs,
        }),
      },
    })
  } catch (error) {
    throw new Error(`回写平台失败：${describeFetchError(error)}`)
  }
  if (!payload || typeof payload.id !== 'string' || !payload.id) {
    throw new Error('平台未返回真实流水线记录，不能把本次交付标记为完成')
  }
  if (payload.clientExecuted !== true) {
    throw new Error('平台未确认本次交付由客户端执行，不能把结果标记为完成')
  }
  if (Array.isArray(payload.stages)) {
    const stages = payload.stages.filter(
      (stage): stage is { key?: unknown; status?: unknown } =>
        typeof stage === 'object' && stage !== null && !Array.isArray(stage),
    )
    const buildClaimed = stages.some(
      (stage) => stage.key === 'build' && stage.status === 'success',
    )
    const upgradeClaimed = stages.some(
      (stage) => stage.key === 'upgrade' && stage.status === 'success',
    )
    if ((buildClaimed && !evidence.buildReport) || (upgradeClaimed && !evidence.upgradeReport)) {
      throw new Error('平台阶段状态与客户端证据不一致，已停止把本次交付标记为完成')
    }
  }
  return payload
}

async function requestDeliveryBuild(
  api: string,
  workItemId: string,
  repoId: string,
  clientId?: string,
): Promise<DeliveryBuildOutcome> {
  const response = await fetch(`${api}/api/pipelines/local/build`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      ...platformHeaders(),
    },
    body: JSON.stringify({
      workItemId,
      repoId,
      ...(clientId ? { clientId } : {}),
    }),
    signal: AbortSignal.timeout(45_000),
  })
  const payload = (await response.json().catch(() => null)) as
    | (Partial<DeliveryBuildOutcome> & { error?: { message?: string } })
    | null
  if (!response.ok) {
    const message =
      payload && typeof payload.message === 'string'
        ? payload.message
        : payload?.error?.message
          ? payload.error.message
        : `HTTP ${response.status}`
    throw new Error(`触发内部编译失败：${message}`)
  }
  if (
    !payload ||
    typeof payload.configured !== 'boolean' ||
    typeof payload.triggered !== 'boolean' ||
    typeof payload.message !== 'string'
  ) {
    throw new Error('平台返回的内部编译结果格式不正确')
  }
  return payload as DeliveryBuildOutcome
}

function failureStageIndex(
  message: string,
  stageResults?: DeliveryStageResult[],
): number {
  if (
    /交付未达到验收要求|blocked and not ready for acceptance|not ready for acceptance/i.test(
      message,
    )
  ) {
    return 2
  }
  if (/没有检测到.*代码文件变更|仅生成说明或报告/.test(message)) return 2
  if (/LOCAL_DELIVERY_PHASE:analysis/.test(message)) return 0
  if (/LOCAL_DELIVERY_PHASE:ldd/.test(message)) return 1
  if (/LOCAL_DELIVERY_PHASE:coding/.test(message)) return 2
  if (/design-report|缺少 delivery-artifacts 中的设计报告/.test(message)) return 1
  if (/integration-report|缺少 delivery-artifacts 中的集成报告/.test(message)) return 3
  if (/推送失败|已取消推送|没有 origin 远端/.test(message)) return 4
  if (
    /创建本地交付提交失败|暂存交付变更|没有可提交的交付变更|HEAD 没有变化|AICR.*审查|aicr-commit|未创建新的提交/.test(
      message,
    )
  ) {
    return 4
  }
  if (/未启用自动提交/.test(message)) return 4
  if (/内部编译|编译系统|Jenkins|编译任务|触发编译/.test(message)) return 5
  if (/Codex 执行失败/.test(message)) return 2
  if (/回写平台|平台未返回|流水线记录/.test(message)) return 8
  if (
    /读取平台|平台服务端|fetch failed|HTTP|超时|timeout|ECONN|ENOTFOUND|EAI_AGAIN/i.test(
      message,
    )
  ) {
    return 0
  }
  if (/路径|分支|Git 工作区|工作区根目录|未提交变更/.test(message)) return 0
  return stageResults?.find((result) => result.status === 'failed')?.index ?? 0
}

async function recordPlatformFailure(
  context: DeliveryAttemptContext,
  message: string,
  failedIndex: number,
): Promise<{ id: string; status?: string }> {
  let reports = context.reports
  if (!reports && context.artifactDir) {
    try {
      reports = deliveryReports(context.artifactDir)
    } catch (error) {
      console.warn(
        `提示：读取交付报告失败，失败流水线将不附带报告：${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  const body = JSON.stringify({
    ...(deliveryJobId() ? { deliveryJobId: deliveryJobId() } : {}),
    outcome: 'failed',
    workItemId: context.item.id,
    repoId: context.repository.id,
    branch: context.branch,
    localPath: reportedDeliveryPath || context.localPath,
    ...(context.commit ? { commit: context.commit } : {}),
    error: message.slice(0, 4_000),
    failedStageIndex: failedIndex,
    autoCommit: context.autoCommit,
    stageResults: context.stageResults,
    reports,
    skillLogs: context.skillLogs,
  })
  let lastError: unknown
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await postFailureRecord(context.api, body)
    } catch (error) {
      lastError = error
      const text = error instanceof Error ? error.message : String(error)
      const status = Number(text.match(/HTTP (\d{3})/)?.[1] ?? 0)
      if ((status && status < 500 && status !== 408 && status !== 429) || attempt === 3) {
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 700))
    }
  }
  throw lastError ?? new Error('回写失败流水线失败')
}

async function postFailureRecord(
  api: string,
  body: string,
): Promise<{ id: string; status?: string }> {
  const response = await fetch(`${api}/api/pipelines/local`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      ...platformHeaders(),
    },
    body,
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) {
    const payload = await response.text().catch(() => '')
    throw new Error(`回写失败流水线失败（HTTP ${response.status}）：${payload}`)
  }
  const payload = (await response.json().catch(() => null)) as {
    id?: unknown
    status?: unknown
  } | null
  if (!payload || typeof payload.id !== 'string' || !payload.id) {
    throw new Error('平台未返回失败流水线记录')
  }
  if (payload.status !== 'failed') {
    throw new Error(`平台返回的失败流水线状态异常：${String(payload.status)}`)
  }
  return { id: payload.id, status: payload.status }
}

function buildPrompt(
  item: WorkItem,
  repository: Repository,
  localPath: string,
  branch: string,
  runDescription: string,
  screenshotPaths: string[],
  feishuContextPath?: string,
): string {
  const phaseMarkerPath = join(localPath, 'delivery-artifacts', item.id, '.phase-current')
  const isDefect = item.type === 'defect'
  const isFeishuDefect = isDefect && item.source === 'feishu'
  const resolutionPath = join(localPath, 'delivery-artifacts', item.id, 'feishu-resolution.md')
  return [
    buildLocalSkillInstruction(
      item,
      { ...repository, localPath },
      {
        requirementBreakdown: item.requirementBreakdown,
        designReference: item.designReference,
        defectNote: item.defectNote,
        screenshotPaths,
      },
    ),
    '',
    '## Client execution contract',
    `Execute only in this client checkout: ${localPath}`,
    `Expected branch: ${branch}`,
    `Platform work item: ${item.id}`,
    runDescription,
    feishuContextPath
      ? `Feishu live work-item context was read from the source system and saved at ${feishuContextPath}. Read it before requirement analysis, including its description, comments, and screenshot paths.`
      : '',
    feishuContextPath
      ? 'Do not claim screenshots or textual details are missing when feishu-context.md contains them. If a screenshot download failed, state the exact warning instead of inventing content.'
      : '',
    'Images are supplied through codex exec --image. Animated GIF/APNG/WebP inputs and MP4 defect videos have already been sampled into ordered contact sheets; read those sheets left-to-right, top-to-bottom and use the recorded frame timeline in feishu-context.md.',
    isDefect
      ? `Work in two explicit phases: defect analysis, then business coding. At the start of each phase persist the phase name to ${phaseMarkerPath}: write \`analysis\`, then \`coding\`. Also print \`LOCAL_DELIVERY_PHASE:analysis\` and \`LOCAL_DELIVERY_PHASE:coding\` when each phase starts. Do not write \`ldd\` or print \`LOCAL_DELIVERY_PHASE:ldd\` for a defect fix. This file is progress telemetry only; never treat it as design or test evidence.`
      : `Work in three explicit phases: requirement analysis, business LDD, then business coding. At the start of each phase persist the phase name to ${phaseMarkerPath}: write \`analysis\`, then \`ldd\`, then \`coding\`. Also print \`LOCAL_DELIVERY_PHASE:analysis\`, \`LOCAL_DELIVERY_PHASE:ldd\`, and \`LOCAL_DELIVERY_PHASE:coding\` when each phase starts. This file is progress telemetry only; never treat it as design or test evidence.`,
    isDefect
      ? 'Do not generate or update a business LDD for this defect fix. Go directly from defect analysis to implementation, and keep the fix scoped to the reported behavior and its regression risk.'
      : 'Phase 2 must generate or update the business LDD affected by this work item under the project LDD convention (for mode-switch work use web/docs/ldd/SME-模式切换-LDD.md). Record the LDD path and key decisions in design-report.md; do not invent an LDD that the code does not follow.',
    isDefect
      ? 'Before coding, extract every defect reproduction condition, expected behavior, acceptance point and unresolved item from feishu-context.md, including comments, static screenshots, animated-image frame sheets and video frame sheets. Resolve the unresolved items in the implementation, or mark an item out of scope with a concrete reason; do not leave TBD, 未定 or 待确认 without justification.'
      : 'Before writing the LDD, extract every requirement detail, acceptance condition and unresolved item from feishu-context.md, including comments, static screenshots, animated-image frame sheets and video frame sheets. Resolve the unresolved items in the design and implementation, or mark an item out of scope with a concrete reason; do not leave TBD, 未定 or 待确认 without justification.',
    isFeishuDefect
      ? `After the fix and verification are complete, create ${resolutionPath} from the actual code diff and test evidence. Use exactly these level-2 headings: 是否遗留BUG, 是否修订引入, 解决方案, 根因分析, 影响面分析. The two yes/no sections must contain only 是 or 否. The 解决方案 section is the authoritative summary of what changed and why it fixes the defect; 根因分析 and 影响面分析 must be derived from and remain consistent with that solution and the observed evidence. Include affected devices, versions, modules, user scenarios, and regression scope. Do not invent facts and do not leave placeholders.`
      : '',
    `Create these evidence files under ${join(localPath, 'delivery-artifacts', item.id)}: ${isDefect ? 'integration-report.md and test-report.md' : 'design-report.md, integration-report.md, and test-report.md'} when the corresponding work actually ran.`,
    'Unit tests and temporary browser harnesses may be added or run as verification, but test files, harness directories, dedicated vite/vitest configs, screenshots and verification scripts are not part of the delivery commit. Put transient harness assets under delivery-artifacts/<work-item>/ or the system temp directory instead of the source tree, and leave any required test files uncommitted.',
    'Write build-report.md or build.log only for a real build, and upgrade-report.md or upgrade.log only for a real authorized device upgrade. Do not create placeholder evidence.',
    'Do not create, amend, stage, or push any Git commit. After this coding run, a separate Codex invocation executes the repository /aicr-commit skill to review the staged diff, write the AICR gate report, and create the local commit. Leave the code changes in the working tree; do not run git add.',
    `At least one non-Markdown source file must change under ${localPath}. Reports and delivery-artifacts alone are not a code delivery.`,
    'Before coding, map every acceptance criterion to a concrete user-visible behavior and the source files that implement it. A model/helper plus unit tests is not a complete delivery when the requested page, API integration, or user flow is still missing. If a required contract or dependency is inaccessible, report the exact blocker and do not present the partial change as complete.',
    'The platform marks build, upgrade, and test as unexecuted unless the matching evidence file exists. Never invent build, device, test, or report results.',
    'If the Codex session exposes a Feishu MCP server named "feishu", use it to read linked Feishu documents, Wiki pages, screenshots or messages when the task needs them.',
    feishuContextPath
      ? 'The Feishu defect description, comments, downloaded images and sampled video frame sheets are authoritative design inputs for this delivery; inspect every attached image and video frame sheet before editing.'
      : '',
    'If the Codex session exposes a Meegle MCP server named "meegle", use it to query live requirement or defect details. The platform-provided work item remains authoritative for scope. MCP output is supporting input, not acceptance evidence; run the required checks before claiming success.',
  ].join('\n')
}

async function confirmPush(branch: string, yes: boolean): Promise<void> {
  if (yes) return
  if (!input.isTTY) {
    throw new Error('非交互式终端执行 push 时必须显式传入 --yes')
  }
  const prompt = createInterface({ input, output })
  try {
    const answer = await prompt.question(`确认将当前提交推送到 origin/${branch}？输入 yes 继续：`)
    if (answer.trim().toLowerCase() !== 'yes') throw new Error('已取消推送')
  } finally {
    prompt.close()
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(usage())
    return
  }
  if (!args.workItem) throw new Error(`缺少 --work-item\n\n${usage()}`)
  if (args.push && !args.run) throw new Error('--push 必须与 --run 一起使用')
  if (args.push && args.noCommit) throw new Error('--push 不能与 --no-commit 同时使用')
  if (args.commitOnly && args.noCommit) throw new Error('--commit-only 不能与 --no-commit 同时使用')
  if (args.close && !args.push) {
    throw new Error('自动解决飞书缺陷必须在提交后推送代码，请同时启用 --push')
  }
  console.log('LOCAL_DELIVERY_STAGE:connectivity')

  const preloaded = preloadedDeliveryBootstrap()
  const [repositories, context] = preloaded
    ? [preloaded.repositories, preloaded.context]
    : await Promise.all([
        fetchRepositories(args.api),
        fetchDeliveryContext(args.api, args.workItem),
      ])
  const stagedScreenshots = stagedDeliveryScreenshotPaths()
  const item = context.workItem
  if (!item || item.id !== args.workItem) throw new Error(`平台中不存在工作项 ${args.workItem}`)
  const contextIssue =
    item.type === 'requirement'
      ? requirementDeliveryContextIssue({
      requirementBreakdown: context.requirementBreakdown,
      designReference: context.designReference,
      screenshotCount: stagedScreenshots.length,
    })
      : undefined
  const repositoryId = args.repo || item.repoId
  const repository = repositories.find((entry) => entry.id === repositoryId)
  if (!repository) throw new Error(`平台中不存在仓库 ${repositoryId}`)

  const localPath = args.path || repository.localPath || ''
  const configuredBranch = args.branch || repository.branch || item.branch
  const deliveryItem: WorkItem = {
    ...item,
    requirementBreakdown: context.requirementBreakdown ?? item.requirementBreakdown,
    designReference: context.designReference ?? item.designReference,
    defectNote: context.defectNote ?? item.defectNote,
    defectResolution: context.defectResolution ?? item.defectResolution,
  }
  const attempt: DeliveryAttemptContext = {
    api: args.api,
    args,
    item: deliveryItem,
    repository,
    branch: configuredBranch || 'unknown',
    localPath,
    autoCommit: !args.noCommit,
    skillLogs: [],
  }
  let removeInterruptHandlers = (): void => {}

  try {
    if (contextIssue) throw new Error(contextIssue)
    if (!localPath) {
      throw new Error('未配置客户端代码路径，请先在仓库配置中填写本地绝对路径')
    }
    const checkout = validateCheckout(localPath, configuredBranch)
    const branch = checkout.branch
    attempt.branch = branch
    attempt.localPath = checkout.checkout
    if (!checkout.remote) console.warn('提示：本地仓库没有 origin 远端，--push 将无法执行')

    if (args.run && !args.commitOnly) {
      attempt.workspaceIsolation = isolatePreexistingDeliveryChanges(
        checkout.checkout,
        item.id,
      )
      if (attempt.workspaceIsolation.active) {
        console.log(
          `已隔离客户端原有未提交变更 ${attempt.workspaceIsolation.preexistingFiles.length} 个，本次只交付 Codex 产生的改动`,
        )
      }
    }

    let interruptHandled = false
    const handleInterrupt = (signal: 'SIGINT' | 'SIGTERM'): void => {
      if (interruptHandled) return
      interruptHandled = true
      console.error(`LOCAL_DELIVERY_INTERRUPT: 收到 ${signal}，正在恢复交付前未提交代码`)
      try {
        restoreDeliveryWorkspace(attempt)
      } finally {
        process.exit(signal === 'SIGINT' ? 130 : 143)
      }
    }
    const onSigint = (): void => handleInterrupt('SIGINT')
    const onSigterm = (): void => handleInterrupt('SIGTERM')
    process.once('SIGINT', onSigint)
    process.once('SIGTERM', onSigterm)
    removeInterruptHandlers = (): void => {
      process.removeListener('SIGINT', onSigint)
      process.removeListener('SIGTERM', onSigterm)
    }

    const artifactDir = join(checkout.checkout, 'delivery-artifacts', item.id)
    attempt.artifactDir = artifactDir
    mkdirSync(artifactDir, { recursive: true })
    const feishuContext = await loadDeliveryFeishuContext({
      artifactDir,
      externalId: item.externalId,
      title: item.title,
      description: item.description,
    })
    if (feishuContext.description) deliveryItem.description = feishuContext.description
    for (const warning of feishuContext.warnings) console.warn(`提示：${warning}`)
    const localImages = await adaptCodexImages(stagedScreenshots, artifactDir, {
      prefix: 'local',
      failOnError: true,
    })
    for (const warning of localImages.warnings) console.warn(`提示：${warning}`)
    const feishuImages = await adaptCodexImages(feishuContext.imagePaths, artifactDir, {
      prefix: 'feishu',
    })
    for (const warning of feishuImages.warnings) console.warn(`提示：${warning}`)
    const feishuVideos = await adaptCodexVideos(feishuContext.videoPaths, artifactDir, {
      prefix: 'feishu-video',
    })
    for (const warning of feishuVideos.warnings) console.warn(`提示：${warning}`)
    for (const adaptation of feishuVideos.adaptations) {
      for (const warning of adaptation.warnings) console.warn(`提示：${warning}`)
    }
    const screenshotPaths = [
      ...localImages.imagePaths,
      ...feishuImages.imagePaths,
      ...feishuVideos.imagePaths,
    ].slice(0, MAX_DELIVERY_SCREENSHOTS)
    if (feishuContext.contextPath) {
      const imageNotes = [...localImages.adaptations, ...feishuImages.adaptations]
        .slice(0, MAX_DELIVERY_SCREENSHOTS)
        .map(
          (adaptation) =>
            adaptation.kind === 'animated'
              ? `- ${basename(adaptation.sourcePath)}：动图共 ${adaptation.frameCount} 帧，按顺序采样 ${adaptation.sampledFrames
                  .map((frame) => `第 ${frame.index + 1} 帧@${frame.atMs}ms`)
                  .join('、')}，合成为 ${adaptation.paths.join(', ')}`
              : `- ${basename(adaptation.sourcePath)}：静态图 ${adaptation.paths.join(', ')}`,
        )
      const videoNotes = feishuVideos.adaptations.map(
        (adaptation) =>
          `- ${basename(adaptation.sourcePath)}：视频${
            adaptation.durationMs ? `时长 ${adaptation.durationMs}ms，` : ''
          }采样 ${adaptation.sampledFrames
            .map((frame) => `第 ${frame.index + 1} 帧@${frame.atMs}ms`)
            .join('、')}，通过 ${adaptation.extractor} 合成为 ${adaptation.paths.join(', ')}`,
      )
      const videoWarnings = feishuVideos.adaptations.flatMap((adaptation) =>
        adaptation.warnings.map((warning) => `${basename(adaptation.sourcePath)}：${warning}`),
      )
      appendFileSync(
        feishuContext.contextPath,
        [
          '',
          '## Codex 图像输入',
          ...(screenshotPaths.length > 0
            ? screenshotPaths.map((path, index) => `- 图像 ${index + 1}：${path}`)
            : ['- 无可传给 Codex 的图片']),
          ...(imageNotes.length > 0 ? ['', '### 图片适配', ...imageNotes] : []),
          ...(videoNotes.length > 0 ? ['', '### 视频抽帧', ...videoNotes] : []),
          ...(feishuImages.warnings.length > 0
            ? ['', '### 图片适配警告', ...feishuImages.warnings.map((item) => `- ${item}`)]
            : []),
          ...(feishuVideos.warnings.length + videoWarnings.length > 0
            ? [
                '',
                '### 视频适配警告',
                ...feishuVideos.warnings.map((item) => `- ${item}`),
                ...videoWarnings.map((item) => `- ${item}`),
              ]
            : []),
          '',
        ].join('\n'),
        'utf8',
      )
    }
    const promptPath = join(artifactDir, 'codex-prompt.md')
    const runDescription = args.run
      ? 'Run the required code changes now; the launcher will not ask for the prompt again.'
      : 'This is a prepared prompt. Do not edit code until a runner starts Codex with this prompt.'
    const prompt = buildPrompt(
      deliveryItem,
      repository,
      checkout.checkout,
      branch,
      runDescription,
      screenshotPaths,
      feishuContext.contextPath,
    )
    writeFileSync(promptPath, `${prompt}\n`, 'utf8')
    const feishuMcp = resolveFeishuMcpRuntime()
    const meegleMcp = resolveMeegleMcpRuntime()

    console.log(JSON.stringify({
      workItem: item.id,
      title: item.title,
      repository: repository.name,
      branch,
      configuredBranch: checkout.configuredBranch ?? null,
      checkout: checkout.checkout,
      head: checkout.head,
      dirty: checkout.dirty,
      remote: checkout.remote || null,
      promptFile: promptPath,
      feishuContextFile: feishuContext.contextPath,
      screenshotFiles: screenshotPaths,
      run: args.run,
      commitOnly: args.commitOnly,
      push: args.push,
      build: args.build,
      autoCommit: !args.noCommit,
      close: args.close,
      codexTimeoutMs,
      commitTimeoutMs,
      feishuMcp: feishuMcp.status,
      meegleMcp: meegleMcp.status,
    }, null, 2))

    if (!args.run) {
      console.log(`\nPrompt 已生成：${promptPath}`)
      console.log('需要立即执行时，在命令末尾增加 --run。')
      return
    }

    const codexCommand = resolveCodexBinary()
    if (!codexCommand) throw new Error(codexBinaryError())
    let mcpArgs: string[] = []
    let codexStartedAt = 0
    const lastMessagePath = join(artifactDir, 'codex-last-message.md')
    if (!args.commitOnly) {
      if (feishuMcpRequired() && !feishuMcp.status.available) {
        throw new Error(`FEISHU_MCP_REQUIRED=true，但飞书 MCP 不可用：${feishuMcp.status.reason ?? '未知原因'}`)
      }
      if (feishuMcp.status.configured && !feishuMcp.status.available) {
        console.warn(`提示：飞书 MCP 已配置但不可用：${feishuMcp.status.reason ?? '未知原因'}`)
      }
      if (meegleMcpRequired() && !meegleMcp.status.available) {
        throw new Error(`MEEGLE_MCP_REQUIRED=true，但 Meegle MCP 不可用：${meegleMcp.status.reason ?? '未知原因'}`)
      }
      if (meegleMcp.status.configured && !meegleMcp.status.available) {
        console.warn(`提示：Meegle MCP 已配置但不可用：${meegleMcp.status.reason ?? '未知原因'}`)
      }
      mcpArgs = [
        ...buildFeishuMcpCodexArgs(feishuMcp),
        ...buildMeegleMcpCodexArgs(meegleMcp),
      ]
      resetDeliveryCodexPhaseMarker(checkout.checkout, item.id)
      console.log('LOCAL_DELIVERY_STAGE:codex')
      codexStartedAt = Date.now()
      const result = spawnSync(
        codexCommand,
        buildCodexExecArgs({
          checkout: checkout.checkout,
          prompt,
          lastMessagePath,
          imagePaths: screenshotPaths,
          mcpArgs,
          ephemeral: ephemeralCodex,
        }),
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024,
          timeout: codexTimeoutMs,
          killSignal: 'SIGKILL',
        },
      )
      writeDeliveryLog(join(artifactDir, 'codex.log'), result.stdout, result.stderr)
      appendParsedSkillLogs(attempt.skillLogs, result.stdout, result.stderr)
      const codexPhase = lastCodexPhase(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)
      const phaseSuffix = codexPhase ? `（LOCAL_DELIVERY_PHASE:${codexPhase}）` : ''
      if (result.error) {
        if ((result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
          throw new Error(
            `Codex 执行失败：Codex 阶段超过 ${Math.round(codexTimeoutMs / 60_000)} 分钟未完成${phaseSuffix}`,
          )
        }
        throw result.error
      }
      if (result.stdout) process.stdout.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
      if (result.status !== 0) {
        const detail = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
          .trim()
          .slice(-4_000)
        throw new Error(
          `Codex 执行失败，退出码 ${result.status ?? 1}${phaseSuffix}${detail ? `：${detail}` : ''}`,
        )
      }
      const headAfterCoding = requireGit(checkout.checkout, ['rev-parse', 'HEAD'], '读取编码后 HEAD')
      if (headAfterCoding !== checkout.head) {
        throw new Error(
          'Codex 执行失败：编码阶段创建了 Git 提交，违反客户端执行契约；提交只能由 /aicr-commit 阶段完成',
        )
      }
    }

    console.log('LOCAL_DELIVERY_STAGE:evidence')
    const evidence = artifactEvidence(artifactDir)
    try {
      evidence.changedFiles = deliveryCodeFiles(workTreeFiles(checkout.checkout))
    } catch (error) {
      console.warn(`提示：读取 Codex 代码变更失败：${error instanceof Error ? error.message : String(error)}`)
    }
    attempt.evidence = evidence

    if (args.commitOnly) {
      const forbidden = forbiddenDeliveryCommitFiles(workTreeFiles(checkout.checkout))
      if (forbidden.length > 0) {
        throw new Error(`工作区包含禁止提交的敏感文件，请先处理：${forbidden.slice(0, 8).join(', ')}`)
      }
    }
    if (evidence.changedFiles.length === 0) {
      throw new Error(
        args.commitOnly
          ? '没有检测到可提交的非 Markdown 代码文件变更；--commit-only 需要已有代码改动'
          : 'Codex 已结束，但没有检测到非 Markdown 代码文件变更；仅生成说明或报告不算完成编码',
      )
    }
    if (!args.commitOnly) {
      const blocker = explicitDeliveryBlocker(artifactDir, lastMessagePath, codexStartedAt)
      if (blocker) throw new Error(`交付未达到验收要求：${blocker}`)
    }
    const missingRequiredReport =
      deliveryItem.type === 'defect'
        ? !evidence.integrationReport
        : !evidence.designReport || !evidence.integrationReport
    if (!args.noCommit && missingRequiredReport) {
      throw new Error(
        deliveryItem.type === 'defect'
          ? '缺少 delivery-artifacts 中的集成报告，已停止创建交付提交'
          : '缺少 delivery-artifacts 中的设计报告或集成报告，已停止创建交付提交',
      )
    }

    let defectResolution: DefectResolution | undefined
    if (args.close && deliveryItem.type === 'defect' && deliveryItem.source === 'feishu') {
      defectResolution = ensureDefectResolutionBeforeCommit({
        checkout: checkout.checkout,
        artifactDir,
        item: deliveryItem,
        codexCommand,
        skillLogs: attempt.skillLogs,
      })
      attempt.defectResolution = defectResolution
    }

    let finalHead: string | undefined
    let excludedFiles: ReturnType<typeof planDeliveryCommitFiles>['excludedFiles'] = []
    if (args.noCommit) {
      console.log('LOCAL_DELIVERY_STAGE:commit')
      const staged = stageDeliveryCommitFiles(checkout.checkout, artifactDir, deliveryItem.id)
      attempt.stagedFileCount = staged.stagedFiles.length
      excludedFiles = staged.excludedFiles
      setCommitSkillOutcome(attempt.skillLogs, 'skipped', {
        detail: `按 --no-commit 跳过 /aicr-commit，已暂存 ${staged.stagedFiles.length} 个文件`,
      })
    } else {
      const committed = commitDeliveredChanges({
        checkout: checkout.checkout,
        branch,
        item: deliveryItem,
        codexCommand,
        mcpArgs: [],
        artifactDir,
        skillLogs: attempt.skillLogs,
      })
      finalHead = committed.head
      excludedFiles = committed.excludedFiles
      attempt.commit = finalHead
    }
    attempt.excludedFiles = excludedFiles
    const stageResults = deliveryStageResults(
      evidence,
      !args.noCommit,
      deliveryItem.type,
      attempt.stagedFileCount ?? 0,
    )
    attempt.stageResults = stageResults
    let internalBuild: DeliveryBuildOutcome | undefined
    if (args.push) {
      console.log('LOCAL_DELIVERY_STAGE:push')
      const actualBranch = requireGit(
        checkout.checkout,
        ['rev-parse', '--abbrev-ref', 'HEAD'],
        '读取提交后分支',
      )
      if (actualBranch !== branch) {
        throw new Error(`推送失败：提交后分支已从 ${branch} 变为 ${actualBranch}，已停止推送`)
      }
      await confirmPush(actualBranch, args.yes)
      if (!checkout.remote) throw new Error('本地仓库没有 origin 远端，无法推送')
      assertExpectedRemote(checkout.checkout)
      const push = git(checkout.checkout, ['push', 'origin', `HEAD:refs/heads/${actualBranch}`])
      if (push.status !== 0) {
        throw new Error(`推送失败：${push.stderr || push.stdout || `退出码 ${push.status}`}`)
      }
      const commitStage = stageResults.find((result) => result.index === 4)
      if (commitStage) {
        commitStage.log = `已创建本地提交 ${finalHead}，已推送至 origin/${actualBranch}`
      }
      const buildStage = stageResults.find((result) => result.index === 5)
      const buildRequested = args.build && repository.buildEnabled !== false
      if (buildRequested) {
        try {
          internalBuild = await requestDeliveryBuild(
            args.api,
            item.id,
            repository.id,
            process.env.ORBIT_AGENT_CLIENT_ID?.trim() || undefined,
          )
        } catch (error) {
          internalBuild = deliveryBuildFailureOutcome(error, { pushed: true })
          console.warn(`LOCAL_DELIVERY_BUILD_WARNING: ${internalBuild.message}`)
        }
      } else {
        internalBuild = {
          configured: false,
          triggered: false,
          message: repository.buildEnabled
            ? '本次交付未选择执行系统编译，编译阶段保持未执行'
            : '仓库已关闭推送后系统编译，本次交付跳过编译；提交、推送与飞书缺陷解决继续执行',
        }
      }
      if (internalBuild.triggered && internalBuild.build) {
        evidence.buildReport = true
        if (buildStage) {
          buildStage.status = 'success'
          buildStage.log = `${internalBuild.message}${
            internalBuild.build.queueUrl ? `；队列 ${internalBuild.build.queueUrl}` : ''
          }`
        }
      } else if (buildStage && !evidence.buildReport) {
        buildStage.status = 'pending'
        buildStage.log = internalBuild.error
          ? `${internalBuild.message}；代码已提交并推送至 origin/${actualBranch}，本次内部编译未触发`
          : internalBuild.message
      }
    } else {
      const buildStage = stageResults.find((result) => result.index === 5)
      if (buildStage && !evidence.buildReport) {
        buildStage.log = '代码未推送到远端，未触发 Jenkins 内部编译'
      }
    }

    if (args.push) {
      try {
        const cleaned = cleanupGeneratedDeliveryFiles(
          checkout.checkout,
          excludedFiles,
          attempt.workspaceIsolation?.preexistingFiles,
        )
        if (cleaned.length > 0) {
          console.log(`已清理本次生成但不参与提交的测试、日志或构建文件 ${cleaned.length} 个`)
        }
      } catch (error) {
        console.warn(
          `LOCAL_DELIVERY_CLEANUP_WARNING: 清理本次生成文件失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    const workspaceRestore = restoreDeliveryWorkspace(attempt)
    removeInterruptHandlers()
    const reports = deliveryReports(artifactDir)
    attempt.reports = reports

    let platformPipeline: unknown = null
    let feishuResolution: Record<string, unknown> | undefined
    try {
      console.log('LOCAL_DELIVERY_STAGE:writeback')
      if (
        args.close &&
        deliveryItem.type === 'defect' &&
        deliveryItem.source === 'feishu' &&
        context.feishuWriteback === 'cli'
      ) {
        feishuResolution = resolveMeegleDefect(
          deliveryItem.externalId ?? '',
          defectResolution!,
        )
        console.log(
          feishuResolution.stateKey === 'CLOSED'
            ? '飞书缺陷已处于已关闭状态，已补写解决信息'
            : feishuResolution.alreadyResolved === true
              ? '飞书缺陷已处于已解决状态，已补写解决信息'
              : `飞书缺陷已流转到${String(feishuResolution.stateName ?? '已解决')}并写入解决信息`,
        )
      }
      platformPipeline = await recordPlatformDelivery(
        args.api,
        args,
        deliveryItem,
        repository,
        checkout.checkout,
        finalHead,
        branch,
        evidence,
        stageResults,
        reports,
        workspaceRestore.warning,
        feishuResolution,
        defectResolution,
        attempt.skillLogs,
      )
    } catch (error) {
      const completedWork = args.noCommit
        ? `本地代码已暂存 ${attempt.stagedFileCount ?? 0} 个文件，未创建提交`
        : `本地代码已提交 ${finalHead}${args.push ? `并推送到 origin/${branch}` : '，尚未推送'}`
      throw new Error(`${completedWork}，但${error instanceof Error ? error.message : String(error)}`)
    }

    cleanupAttemptArtifacts(attempt, '平台回写完成')

    console.log(JSON.stringify({
      status: 'success',
      workItem: item.id,
      checkout: checkout.checkout,
      branch,
      configuredBranch: checkout.configuredBranch ?? null,
      previousHead: checkout.head,
      commit: finalHead ?? null,
      stagedFileCount: attempt.stagedFileCount ?? 0,
      pushed: args.push,
      build: args.build,
      changedFiles: evidence.changedFiles,
      evidence: {
        designReport: evidence.designReport,
        integrationReport: evidence.integrationReport,
        testReport: evidence.testReport,
        buildReport: evidence.buildReport,
        upgradeReport: evidence.upgradeReport,
      },
      internalBuild,
      feishuResolution,
      workspaceRestore,
      stageResults,
      skillLogs: attempt.skillLogs,
      platformPipeline,
      promptFile: promptPath,
      screenshotFiles: screenshotPaths,
      lastMessageFile: lastMessagePath,
    }, null, 2))
  } catch (error) {
    removeInterruptHandlers()
    restoreDeliveryWorkspace(attempt)
    const message = error instanceof Error ? error.message : String(error)
    let recordedPipelineId: string | undefined
    let recordErrorMessage: string | undefined
    if (!attempt.failureRecorded) {
      if (!attempt.stageResults && attempt.evidence) {
        attempt.stageResults = deliveryStageResults(
          attempt.evidence,
          Boolean(attempt.commit),
          attempt.item.type,
          attempt.stagedFileCount ?? 0,
        )
      }
      const failedIndex = failureStageIndex(message, attempt.stageResults)
      const failedStage = attempt.stageResults?.find((stage) => stage.index === failedIndex)
      if (failedStage) {
        failedStage.status = 'failed'
        failedStage.log = message.slice(0, 500)
      }
      try {
        const failure = await recordPlatformFailure(
          attempt,
          message,
          failedIndex,
        )
        attempt.failureRecorded = true
        recordedPipelineId = failure.id
        console.error(`平台已记录失败流水线 ${failure.id}`)
      } catch (recordError) {
        recordErrorMessage =
          recordError instanceof Error ? recordError.message : String(recordError)
        console.error(`LOCAL_DELIVERY_RECORD_ERROR: ${recordErrorMessage}`)
      }
    }
    if (attempt.failureRecorded) {
      cleanupAttemptArtifacts(attempt, '失败流水线记录完成')
    }
    if (recordedPipelineId) {
      throw new Error(`${message}（平台已记录失败流水线 ${recordedPipelineId}）`)
    }
    if (recordErrorMessage) {
      throw new Error(`${message}（失败记录回写平台失败：${recordErrorMessage}）`)
    }
    throw error
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`LOCAL_DELIVERY_ERROR: ${message}`)
  process.exitCode = 1
})
