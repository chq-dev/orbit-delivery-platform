import { randomUUID } from 'node:crypto'
import type { AppDatabase } from '../db/database.js'
import { notFound } from '../domain/errors.js'
import { nowIso } from '../domain/time.js'
import type { CredentialVault } from '../security/vault.js'
import { readBuildStatusWithFallback } from './buildAgentService.js'
import type { BuildTriggerResult } from './buildService.js'
import type { JenkinsBuildStatus } from './jenkinsService.js'
import type { LocalProjectBuildResult } from './localProjectBuildPayload.js'
import { syncProjectBuildFromAgentCommand } from './projectBuildState.js'
import { getRepository } from './repositoryService.js'

export type ProjectBuildMode = 'jenkins' | 'local'
export type ProjectBuildStatus = 'queued' | 'running' | 'success' | 'failed'

export interface ProjectBuildResult {
  trigger?: BuildTriggerResult
  localBuild?: LocalProjectBuildResult
  jenkins?: JenkinsBuildStatus
}

export interface ProjectBuild {
  id: string
  repoId: string
  mode: ProjectBuildMode
  status: ProjectBuildStatus
  stage: string
  message?: string
  error?: string
  accountId?: string
  clientId?: string
  agentCommandId?: string
  jobName?: string
  jobUrl?: string
  queueUrl?: string
  buildUrl?: string
  result?: ProjectBuildResult
  refreshError?: string
  startedAt: string
  updatedAt: string
  finishedAt?: string
}

interface ProjectBuildRow {
  id: string
  owner_user_id: string
  repo_id: string
  mode: ProjectBuildMode
  status: ProjectBuildStatus
  stage: string
  message: string | null
  error: string | null
  account_id: string
  client_id: string
  agent_command_id: string
  job_name: string
  job_url: string
  queue_url: string
  build_url: string
  result_json: string | null
  created_at: string
  updated_at: string
  finished_at: string | null
}

const SELECT = `SELECT id, owner_user_id, repo_id, mode, status, stage, message, error,
                       account_id, client_id, agent_command_id, job_name, job_url, queue_url,
                       build_url, result_json, created_at, updated_at, finished_at
                FROM project_builds`

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseUnknown(value: string | null): unknown {
  if (!value) return undefined
  try {
    return JSON.parse(value) as unknown
  } catch {
    return undefined
  }
}

function parseResult(value: string | null): ProjectBuildResult | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    return isRecord(parsed) ? (parsed as ProjectBuildResult) : undefined
  } catch {
    return undefined
  }
}

function rowToProjectBuild(row: ProjectBuildRow): ProjectBuild {
  return {
    id: row.id,
    repoId: row.repo_id,
    mode: row.mode,
    status: row.status,
    stage: row.stage,
    message: row.message || undefined,
    error: row.error || undefined,
    accountId: row.account_id || undefined,
    clientId: row.client_id || undefined,
    agentCommandId: row.agent_command_id || undefined,
    jobName: row.job_name || undefined,
    jobUrl: row.job_url || undefined,
    queueUrl: row.queue_url || undefined,
    buildUrl: row.build_url || undefined,
    result: parseResult(row.result_json),
    startedAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at || undefined,
  }
}

function repositoryOwner(db: AppDatabase, repoId: string, ownerUserId?: string): string {
  const row = (ownerUserId
    ? db
        .prepare('SELECT owner_user_id FROM repositories WHERE id = ? AND owner_user_id = ?')
        .get(repoId, ownerUserId)
    : db.prepare('SELECT owner_user_id FROM repositories WHERE id = ?').get(repoId)) as
    | { owner_user_id: string }
    | undefined
  if (!row) throw notFound('代码仓库')
  return row.owner_user_id || ownerUserId || ''
}

export function recordJenkinsProjectBuild(
  db: AppDatabase,
  input: {
    repoId: string
    accountId: string
    clientId?: string
    result?: BuildTriggerResult
    error?: string
  },
  ownerUserId?: string,
): ProjectBuild {
  getRepository(db, input.repoId, ownerUserId)
  const owner = repositoryOwner(db, input.repoId, ownerUserId)
  const now = nowIso()
  const id = `build-${randomUUID()}`
  const result = input.result
  db.prepare(
    `INSERT INTO project_builds
      (id, owner_user_id, repo_id, mode, status, stage, message, error, account_id, client_id,
       agent_command_id, job_name, job_url, queue_url, build_url, result_json, created_at, updated_at, finished_at)
     VALUES (?, ?, ?, 'jenkins', ?, ?, ?, ?, ?, ?, '', ?, ?, ?, '', ?, ?, ?, ?)`,
  ).run(
    id,
    owner,
    input.repoId,
    result ? 'queued' : 'failed',
    result ? '已进入 Jenkins 构建队列' : '触发 Jenkins 编译失败',
    result ? '等待 Jenkins 调度' : null,
    input.error || null,
    input.accountId,
    input.clientId || '',
    result?.jobName || '',
    result?.jobUrl || '',
    result?.queueUrl || '',
    result ? JSON.stringify({ trigger: result }).slice(0, 64 * 1024) : null,
    now,
    now,
    result ? null : now,
  )
  return getProjectBuildRow(db, id)
}

export function recordLocalProjectBuild(
  db: AppDatabase,
  input: { repoId: string; clientId: string; commandId: string },
  ownerUserId?: string,
): ProjectBuild {
  getRepository(db, input.repoId, ownerUserId)
  const owner = repositoryOwner(db, input.repoId, ownerUserId)
  const now = nowIso()
  const id = `build-${randomUUID()}`
  db.prepare(
    `INSERT INTO project_builds
      (id, owner_user_id, repo_id, mode, status, stage, message, error, account_id, client_id,
       agent_command_id, job_name, job_url, queue_url, build_url, result_json, created_at, updated_at, finished_at)
     VALUES (?, ?, ?, 'local', 'queued', '已下发执行客户端', ?, NULL, '', ?, ?, '', '', '', '', NULL, ?, ?, NULL)`,
  ).run(
    id,
    owner,
    input.repoId,
    '等待执行客户端领取',
    input.clientId,
    input.commandId,
    now,
    now,
  )
  return getProjectBuildRow(db, id)
}

function getProjectBuildRow(db: AppDatabase, id: string): ProjectBuild {
  const row = db.prepare(`${SELECT} WHERE id = ?`).get(id) as ProjectBuildRow | undefined
  if (!row) throw notFound('编译记录')
  return rowToProjectBuild(row)
}

export function getProjectBuild(
  db: AppDatabase,
  id: string,
  ownerUserId?: string,
): ProjectBuild {
  const row = (ownerUserId
    ? db.prepare(`${SELECT} WHERE id = ? AND owner_user_id = ?`).get(id, ownerUserId)
    : db.prepare(`${SELECT} WHERE id = ?`).get(id)) as ProjectBuildRow | undefined
  if (!row) throw notFound('编译记录')
  return rowToProjectBuild(row)
}

export function listProjectBuilds(
  db: AppDatabase,
  repoId: string,
  ownerUserId?: string,
  limit = 10,
): ProjectBuild[] {
  getRepository(db, repoId, ownerUserId)
  const rows = (ownerUserId
    ? db
        .prepare(`${SELECT} WHERE repo_id = ? AND owner_user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(repoId, ownerUserId, limit)
    : db
        .prepare(`${SELECT} WHERE repo_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(repoId, limit)) as ProjectBuildRow[]
  for (const row of rows) {
    if (row.mode !== 'local' || row.status === 'success' || row.status === 'failed') continue
    const command = db
      .prepare('SELECT status, result_json, error FROM feishu_agent_commands WHERE id = ?')
      .get(row.agent_command_id) as
      | { status: 'pending' | 'running' | 'succeeded' | 'failed'; result_json: string | null; error: string | null }
      | undefined
    if (!command) continue
    syncProjectBuildFromAgentCommand(db, {
      commandId: row.agent_command_id,
      commandStatus: command.status,
      result: parseUnknown(command.result_json),
      error: command.error || undefined,
    })
  }
  const currentRows = (ownerUserId
    ? db
        .prepare(`${SELECT} WHERE repo_id = ? AND owner_user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(repoId, ownerUserId, limit)
    : db
        .prepare(`${SELECT} WHERE repo_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(repoId, limit)) as ProjectBuildRow[]
  return currentRows.map(rowToProjectBuild)
}

export async function refreshProjectBuild(
  db: AppDatabase,
  vault: CredentialVault,
  id: string,
  ownerUserId?: string,
): Promise<ProjectBuild> {
  let build = getProjectBuild(db, id, ownerUserId)
  if (build.mode === 'local') {
    if (build.agentCommandId) {
      const command = db
        .prepare('SELECT status, result_json, error FROM feishu_agent_commands WHERE id = ?')
        .get(build.agentCommandId) as
        | { status: 'pending' | 'running' | 'succeeded' | 'failed'; result_json: string | null; error: string | null }
        | undefined
      if (command) {
        syncProjectBuildFromAgentCommand(db, {
          commandId: build.agentCommandId,
          commandStatus: command.status,
          result: parseUnknown(command.result_json),
          error: command.error || undefined,
        })
        build = getProjectBuild(db, id, ownerUserId)
      }
    }
    return build
  }

  if (
    !build.accountId ||
    (!build.queueUrl && !build.buildUrl) ||
    build.status === 'success' ||
    build.status === 'failed'
  ) {
    return build
  }

  try {
    const status = await readBuildStatusWithFallback(
      db,
      vault,
      build.accountId,
      build.queueUrl,
      build.buildUrl,
      build.clientId,
      ownerUserId,
    )
    const now = nowIso()
    const result = { ...(build.result ?? {}), jenkins: status }
    const finished = status.status === 'success' || status.status === 'failed'
    db.prepare(
      `UPDATE project_builds
       SET status = ?, stage = ?, error = NULL, build_url = ?, result_json = ?,
           updated_at = ?, finished_at = ?
       WHERE id = ?`,
    ).run(
      status.status,
      status.stage,
      status.buildUrl || build.buildUrl || '',
      JSON.stringify(result).slice(0, 64 * 1024),
      now,
      finished ? now : null,
      id,
    )
    return getProjectBuild(db, id, ownerUserId)
  } catch (error) {
    return {
      ...build,
      refreshError: error instanceof Error ? error.message : String(error),
    }
  }
}
