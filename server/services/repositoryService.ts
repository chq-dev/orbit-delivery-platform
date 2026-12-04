import { isAbsolute } from 'node:path'
import type { AppDatabase } from '../db/database.js'
import { defaultOwnerUserId } from '../db/ownership.js'
import { nextSequence } from '../db/sequences.js'
import { conflict, notFound, unprocessable } from '../domain/errors.js'
import { formatDisplayTime, nowIso } from '../domain/time.js'
import type {
  DeviceType,
  DeviceUploadMethod,
  Repository,
  RepositoryStatus,
} from '../domain/types.js'
import {
  booleanValue,
  httpUrl,
  httpsDeviceTarget,
  oneOf,
  optionalText,
  requiredText,
} from '../domain/validation.js'

interface RepositoryRow {
  id: string
  name: string
  url: string
  branch: string
  local_path: string
  build_enabled: number
  build_account_id: string
  local_build_command: string
  device_account_id: string
  device_type: DeviceType
  device_upload_method: DeviceUploadMethod
  device_address: string
  device_upload_command: string
  language: string
  account_id: string
  last_sync: string
  status: RepositoryStatus
  latest_version: string
}

export interface RepositoryInput {
  name: unknown
  url: unknown
  branch: unknown
  localPath?: unknown
  buildEnabled?: unknown
  buildAccountId?: unknown
  localBuildCommand?: unknown
  deviceAccountId?: unknown
  deviceType?: unknown
  deviceUploadMethod?: unknown
  deviceAddress?: unknown
  deviceUploadCommand?: unknown
  language: unknown
  accountId: unknown
}

export interface RepositoryUpdateInput {
  branch?: unknown
  localPath?: unknown
  buildEnabled?: unknown
  buildAccountId?: unknown
  localBuildCommand?: unknown
  deviceAccountId?: unknown
  deviceType?: unknown
  deviceUploadMethod?: unknown
  deviceAddress?: unknown
  deviceUploadCommand?: unknown
}

function rowToRepository(row: RepositoryRow): Repository {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    branch: row.branch,
    localPath: row.local_path,
    buildEnabled: row.build_enabled === 1,
    buildAccountId: row.build_account_id,
    localBuildCommand: row.local_build_command,
    deviceAccountId: row.device_account_id,
    deviceType: row.device_type,
    deviceUploadMethod: row.device_upload_method,
    deviceAddress: row.device_address,
    deviceUploadCommand: row.device_upload_command,
    language: row.language,
    accountId: row.account_id,
    lastSync: formatDisplayTime(row.last_sync),
    status: row.status,
    latestVersion: row.latest_version,
  }
}

export function listRepositories(db: AppDatabase, ownerUserId?: string): Repository[] {
  const select = `SELECT id, name, url, branch, local_path, build_enabled, build_account_id,
                         local_build_command, device_account_id, device_type, device_upload_method, device_address, device_upload_command,
                         language, account_id, last_sync, status, latest_version
                  FROM repositories`
  const rows = (ownerUserId === undefined
    ? db.prepare(`${select} ORDER BY created_at ASC, id ASC`).all()
    : db
        .prepare(`${select} WHERE owner_user_id = ? ORDER BY created_at ASC, id ASC`)
        .all(ownerUserId)) as RepositoryRow[]
  return rows.map(rowToRepository)
}

export function getRepository(
  db: AppDatabase,
  id: string,
  ownerUserId?: string,
): Repository {
  const select = `SELECT id, name, url, branch, local_path, build_enabled, build_account_id,
                         local_build_command, device_account_id, device_type, device_upload_method, device_address, device_upload_command,
                         language, account_id, last_sync, status, latest_version
                  FROM repositories WHERE id = ?`
  const row = (ownerUserId === undefined
    ? db.prepare(select).get(id)
    : db.prepare(`${select} AND owner_user_id = ?`).get(id, ownerUserId)) as
    | RepositoryRow
    | undefined
  if (!row) throw notFound('代码仓库')
  return rowToRepository(row)
}

export function createRepository(
  db: AppDatabase,
  input: RepositoryInput,
  ownerUserId?: string,
): Repository {
  const name = requiredText(input.name, '仓库名称', { max: 200 })
  const url = httpUrl(input.url, '仓库地址')
  const branch = requiredText(input.branch, '默认分支', { max: 200 })
  const localPath = normalizeClientPath(input.localPath)
  const buildEnabled = booleanValue(input.buildEnabled, '系统编译开关', true)
  const buildAccountId = normalizeBuildAccountId(
    db,
    input.buildAccountId,
    '',
    ownerUserId,
  )
  const localBuildCommand = normalizeCommand(input.localBuildCommand, '本地编译命令')
  const deviceAccountId = normalizeDeviceAccountId(
    db,
    input.deviceAccountId,
    '',
    ownerUserId,
  )
  const deviceType = normalizeDeviceType(input.deviceType, 'AC')
  const deviceUploadMethod = normalizeDeviceUploadMethod(input.deviceUploadMethod, 'https')
  const deviceAddress = normalizeDeviceAddress(input.deviceAddress, deviceUploadMethod)
  const deviceUploadCommand = normalizeCommand(input.deviceUploadCommand, '设备上传指令')
  const language = optionalText(input.language, '开发语言', 100) ?? 'Vue 3 + Lua'
  const accountId = requiredText(input.accountId, 'Git 账号', { max: 200 })

  const account = db
    .prepare(
      ownerUserId === undefined
        ? 'SELECT platform, owner_user_id FROM accounts WHERE id = ?'
        : 'SELECT platform, owner_user_id FROM accounts WHERE id = ? AND owner_user_id = ?',
    )
    .get(...(ownerUserId === undefined ? [accountId] : [accountId, ownerUserId])) as
    | { platform: string; owner_user_id: string }
    | undefined
  if (!account) throw notFound('Git 账号')
  if (account.platform !== 'git') throw conflict('仓库只能关联 Git 平台账号')
  const repositoryOwner = defaultOwnerUserId(db, account.owner_user_id || ownerUserId)

  const duplicate = db
    .prepare('SELECT id FROM repositories WHERE owner_user_id = ? AND url = ?')
    .get(repositoryOwner, url) as { id: string } | undefined
  if (duplicate) throw conflict('该仓库地址已接入')

  const now = nowIso()
  const id = `repo-${nextSequence(db, 'repository', 1)}`
  db.prepare(
    `INSERT INTO repositories
      (id, owner_user_id, name, url, branch, local_path, build_enabled, build_account_id,
       local_build_command, device_account_id, device_type, device_upload_method, device_address, device_upload_command,
       language, account_id, last_sync, status, latest_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'healthy', '待构建', ?, ?)`,
  ).run(
    id,
    repositoryOwner,
    name,
    url,
    branch,
    localPath,
    buildEnabled ? 1 : 0,
    buildAccountId,
    localBuildCommand,
    deviceAccountId,
    deviceType,
    deviceUploadMethod,
    deviceAddress,
    deviceUploadCommand,
    language,
    accountId,
    now,
    now,
    now,
  )

  return getRepository(db, id)
}

export function updateRepositorySettings(
  db: AppDatabase,
  id: string,
  input: RepositoryUpdateInput,
  ownerUserId?: string,
): Repository {
  const repository = (ownerUserId === undefined
    ? db
        .prepare(
          `SELECT id, branch, local_path, build_enabled, build_account_id,
                  local_build_command, device_account_id, device_type, device_upload_method, device_address, device_upload_command
           FROM repositories WHERE id = ?`,
        )
        .get(id)
    : db
        .prepare(
          `SELECT id, branch, local_path, build_enabled, build_account_id,
                  local_build_command, device_account_id, device_type, device_upload_method, device_address, device_upload_command
           FROM repositories WHERE id = ? AND owner_user_id = ?`,
        )
        .get(id, ownerUserId)) as
    | {
        id: string
        branch: string
        local_path: string
        build_enabled: number
        build_account_id: string
        local_build_command: string
        device_account_id: string
        device_type: DeviceType
        device_upload_method: DeviceUploadMethod
        device_address: string
        device_upload_command: string
      }
    | undefined
  if (!repository) throw notFound('代码仓库')

  const branch = input.branch === undefined
    ? repository.branch
    : requiredText(input.branch, '默认管理分支', { max: 200 })
  const localPath = input.localPath === undefined
    ? repository.local_path
    : normalizeClientPath(input.localPath)
  const buildEnabled = input.buildEnabled === undefined
    ? repository.build_enabled === 1
    : booleanValue(input.buildEnabled, '系统编译开关')
  const buildAccountId = normalizeBuildAccountId(
    db,
    input.buildAccountId,
    repository.build_account_id,
    ownerUserId,
  )
  const localBuildCommand = input.localBuildCommand === undefined
    ? repository.local_build_command
    : normalizeCommand(input.localBuildCommand, '本地编译命令')
  const deviceAccountId = input.deviceAccountId === undefined
    ? repository.device_account_id
    : normalizeDeviceAccountId(db, input.deviceAccountId, repository.device_account_id, ownerUserId)
  const deviceType = input.deviceType === undefined
    ? repository.device_type
    : normalizeDeviceType(input.deviceType, repository.device_type)
  const deviceUploadMethod = input.deviceUploadMethod === undefined
    ? repository.device_upload_method
    : normalizeDeviceUploadMethod(input.deviceUploadMethod, repository.device_upload_method)
  const deviceAddress = input.deviceAddress === undefined
    ? repository.device_address
    : normalizeDeviceAddress(input.deviceAddress, deviceUploadMethod)
  const deviceUploadCommand = input.deviceUploadCommand === undefined
    ? repository.device_upload_command
    : normalizeCommand(input.deviceUploadCommand, '设备上传指令')

  db.transaction(() => {
    db.prepare(
      `UPDATE repositories
       SET branch = ?, local_path = ?, build_enabled = ?, build_account_id = ?,
           local_build_command = ?, device_account_id = ?, device_type = ?, device_upload_method = ?, device_address = ?,
           device_upload_command = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      branch,
      localPath,
      buildEnabled ? 1 : 0,
      buildAccountId,
      localBuildCommand,
      deviceAccountId,
      deviceType,
      deviceUploadMethod,
      deviceAddress,
      deviceUploadCommand,
      nowIso(),
      id,
    )
    db.prepare('UPDATE work_items SET branch = ? WHERE repo_id = ?').run(branch, id)
  })()

  return getRepository(db, id, ownerUserId)
}

function normalizeCommand(value: unknown, field: string): string {
  return optionalText(value, field, 4_000) ?? ''
}

function normalizeDeviceType(value: unknown, fallback: DeviceType): DeviceType {
  if (value === undefined || value === null || value === '') return fallback
  return oneOf(value, '设备类型', ['AC', 'AP', 'SWITCH'] as const)
}

function normalizeDeviceUploadMethod(
  value: unknown,
  fallback: DeviceUploadMethod,
): DeviceUploadMethod {
  if (value === undefined || value === null || value === '') return fallback
  return oneOf(value, '设备上传方式', ['https', 'ssh'] as const)
}

function normalizeDeviceAddress(
  value: unknown,
  method: DeviceUploadMethod,
): string {
  if (value === undefined || value === null || value === '') return ''
  const address = requiredText(value, '设备地址', { max: 2_000 })
  if (/\s/.test(address)) throw unprocessable('设备地址不能包含空白字符')
  if (method === 'https') return httpsDeviceTarget(address, '设备地址')
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(address)) {
    throw unprocessable('SSH 设备地址不能使用 http/https 等协议前缀')
  }
  return address
}

function normalizeClientPath(value: unknown): string {
  if (value === undefined || value === null || value === '') return ''
  const localPath = requiredText(value, '客户端代码路径', { max: 1_000 })
  if (!isAbsolute(localPath)) throw unprocessable('客户端代码路径必须是绝对路径')
  return localPath
}

function normalizeDeviceAccountId(
  db: AppDatabase,
  value: unknown,
  fallback: string,
  ownerUserId?: string,
): string {
  if (value === undefined) return fallback
  if (value === null || value === '') return ''
  const id = requiredText(value, '设备账号', { max: 200 })
  const account = db
    .prepare(
      ownerUserId === undefined
        ? 'SELECT platform FROM accounts WHERE id = ?'
        : 'SELECT platform FROM accounts WHERE id = ? AND owner_user_id = ?',
    )
    .get(...(ownerUserId === undefined ? [id] : [id, ownerUserId])) as
    | { platform: string }
    | undefined
  if (!account) throw notFound('设备账号')
  if (account.platform !== 'device') throw conflict('仓库只能关联设备平台账号')
  return id
}

function normalizeBuildAccountId(
  db: AppDatabase,
  value: unknown,
  fallback: string,
  ownerUserId?: string,
): string {
  if (value === undefined) return fallback
  if (value === null || value === '') return ''
  const id = requiredText(value, '编译系统账号', { max: 200 })
  const account = db
    .prepare(
      ownerUserId === undefined
        ? 'SELECT platform FROM accounts WHERE id = ?'
        : 'SELECT platform FROM accounts WHERE id = ? AND owner_user_id = ?',
    )
    .get(...(ownerUserId === undefined ? [id] : [id, ownerUserId])) as
    | { platform: string }
    | undefined
  if (!account) throw notFound('编译系统账号')
  if (account.platform !== 'build') throw conflict('仓库只能关联编译平台账号')
  return id
}
