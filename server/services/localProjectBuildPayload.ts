import { isAbsolute } from 'node:path'
import { unprocessable } from '../domain/errors.js'
import { httpsDeviceTarget, oneOf, optionalText, requiredText } from '../domain/validation.js'
import type { DeviceType, DeviceUploadMethod } from '../domain/types.js'

export interface LocalProjectDeviceSpec {
  accountId: string
  username: string
  password: string
}

export interface LocalProjectBuildPayload {
  repoId: string
  localPath: string
  buildCommand: string
  deviceAccountId?: string
  deviceSpec?: LocalProjectDeviceSpec
  deviceType: DeviceType
  uploadMethod: DeviceUploadMethod
  deviceAddress: string
  uploadCommand: string
}

export interface LocalProjectBuildStepResult {
  command: string
  exitCode: number
  timedOut: boolean
  durationMs: number
  stdout: string
  stderr: string
}

export interface LocalProjectBuildResult {
  ok: boolean
  repoId: string
  localPath: string
  deviceType: DeviceType
  uploadMethod: DeviceUploadMethod
  deviceAddress: string
  build: LocalProjectBuildStepResult
  upload?: LocalProjectBuildStepResult
  commandSource?: 'manual' | 'project' | 'mixed'
  projectScopes?: ('web' | 'lua')[]
  error?: string
  completedAt: string
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw unprocessable('本地编译命令参数格式不正确')
  }
  return value as Record<string, unknown>
}

function parseDeviceSpec(value: unknown): LocalProjectDeviceSpec | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw unprocessable('设备凭据格式不正确')
  }
  const input = value as Record<string, unknown>
  return {
    accountId: requiredText(input.accountId, '设备账号', { max: 200 }),
    username: requiredText(input.username, '设备用户名', { max: 200 }),
    password: requiredText(input.password, '设备密码', { max: 2_000 }),
  }
}

export function parseLocalProjectBuildPayload(value: unknown): LocalProjectBuildPayload {
  const input = record(value)
  const repoId = requiredText(input.repoId, '代码仓库', { max: 200 })
  const localPath = optionalText(input.localPath, '客户端代码路径', 1_000) ?? ''
  if (localPath && !isAbsolute(localPath)) {
    throw unprocessable('客户端代码路径必须是绝对路径')
  }
  const buildCommand = optionalText(input.buildCommand, '本地编译命令', 4_000) ?? ''
  const deviceAccountId = optionalText(input.deviceAccountId, '设备账号', 200)
  const deviceSpec = parseDeviceSpec(input.deviceSpec)
  const deviceType = oneOf(input.deviceType, '设备类型', ['AC', 'AP', 'SWITCH'] as const)
  const uploadMethod = oneOf(input.uploadMethod, '设备上传方式', ['https', 'ssh'] as const)
  const deviceAddress = requiredText(input.deviceAddress, '设备地址', { max: 2_000 })
  if (/\s/.test(deviceAddress)) throw unprocessable('设备地址不能包含空白字符')
  if (uploadMethod === 'https') {
    httpsDeviceTarget(deviceAddress, '设备地址')
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(deviceAddress)) {
    throw unprocessable('SSH 设备地址不能使用 http/https 等协议前缀')
  }
  const uploadCommand = optionalText(input.uploadCommand, '设备上传指令', 4_000) ?? ''
  return {
    repoId,
    localPath,
    buildCommand,
    ...(deviceAccountId ? { deviceAccountId } : {}),
    ...(deviceSpec ? { deviceSpec } : {}),
    deviceType,
    uploadMethod,
    deviceAddress,
    uploadCommand,
  }
}
