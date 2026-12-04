import type { AppDatabase } from '../db/database.js'
import { nowIso } from '../domain/time.js'
import type { LocalProjectBuildResult } from './localProjectBuildPayload.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJson(value: string | null): Record<string, unknown> {
  if (!value) return {}
  try {
    const parsed = JSON.parse(value) as unknown
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function syncProjectBuildFromAgentCommand(
  db: AppDatabase,
  input: {
    commandId: string
    commandStatus: 'pending' | 'running' | 'succeeded' | 'failed'
    result?: unknown
    error?: string
  },
): void {
  const row = db
    .prepare(
      'SELECT id, result_json FROM project_builds WHERE agent_command_id = ? AND mode = ?',
    )
    .get(input.commandId, 'local') as { id: string; result_json: string | null } | undefined
  if (!row) return

  const existing = parseJson(row.result_json)
  const localBuild =
    isRecord(input.result) && isRecord(input.result.localBuild)
      ? (input.result.localBuild as unknown as LocalProjectBuildResult)
      : undefined
  const nextResult = localBuild
    ? { ...existing, localBuild }
    : existing
  let status: 'queued' | 'running' | 'success' | 'failed'
  let stage: string
  if (input.commandStatus === 'pending') {
    status = 'queued'
    stage = '等待执行客户端领取编译任务'
  } else if (input.commandStatus === 'running') {
    status = 'running'
    stage = '执行客户端正在本地编译并上传设备'
  } else if (input.commandStatus === 'succeeded' && localBuild?.ok === true) {
    status = 'success'
    stage = '本地编译与设备上传完成'
  } else if (input.commandStatus === 'succeeded' && localBuild?.ok === false) {
    status = 'failed'
    stage = '本地编译或设备上传失败'
  } else if (input.commandStatus === 'succeeded') {
    status = 'success'
    stage = '执行客户端已完成编译任务'
  } else {
    status = 'failed'
    stage = '执行客户端执行编译任务失败'
  }
  const finished = status === 'success' || status === 'failed'
  const now = nowIso()
  db.prepare(
    `UPDATE project_builds
     SET status = ?, stage = ?, error = ?, result_json = ?, updated_at = ?, finished_at = ?
     WHERE id = ?`,
  ).run(
    status,
    stage,
    input.error || localBuild?.error || null,
    JSON.stringify(nextResult).slice(0, 64 * 1024),
    now,
    finished ? now : null,
    row.id,
  )
}
