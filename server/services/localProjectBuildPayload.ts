import { isAbsolute } from 'node:path'
import { unprocessable } from '../domain/errors.js'
import { httpsUrl, oneOf, optionalText, requiredText } from '../domain/validation.js'
import type { DeviceType, DeviceUploadMethod } from '../domain/types.js'

export interface LocalProjectBuildPayload {
  repoId: string
  localPath: string
  buildCommand: string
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
  error?: string
  completedAt: string
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw unprocessable('本地编译命令参数格式不正确')
  }
  return value as Record<string, unknown>
}

export function parseLocalProjectBuildPayload(value: unknown): LocalProjectBuildPayload {
  const input = record(value)
  const repoId = requiredText(input.repoId, '代码仓库', { max: 200 })
  const localPath = optionalText(input.localPath, '客户端代码路径', 1_000) ?? ''
  if (localPath && !isAbsolute(localPath)) {
    throw unprocessable('客户端代码路径必须是绝对路径')
  }
  const buildCommand = requiredText(input.buildCommand, '本地编译命令', { max: 4_000 })
  const deviceType = oneOf(input.deviceType, '设备类型', ['AC', 'AP', 'SWITCH'] as const)
  const uploadMethod = oneOf(input.uploadMethod, '设备上传方式', ['https', 'ssh'] as const)
  const deviceAddress = requiredText(input.deviceAddress, '设备地址', { max: 2_000 })
  if (/\s/.test(deviceAddress)) throw unprocessable('设备地址不能包含空白字符')
  if (uploadMethod === 'https') {
    httpsUrl(deviceAddress, '设备地址')
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(deviceAddress)) {
    throw unprocessable('SSH 设备地址不能使用 http/https 等协议前缀')
  }
  const uploadCommand = requiredText(input.uploadCommand, '设备上传指令', { max: 4_000 })
  return {
    repoId,
    localPath,
    buildCommand,
    deviceType,
    uploadMethod,
    deviceAddress,
    uploadCommand,
  }
}
