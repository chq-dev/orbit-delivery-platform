import type { AppDatabase } from '../db/database.js'
import { unprocessable } from '../domain/errors.js'
import {
  enqueueFeishuAgentCommand,
  resolveCommandClientId,
  type FeishuAgentCommand,
} from './feishuAgentBridgeService.js'
import { parseLocalProjectBuildPayload } from './localProjectBuildPayload.js'
import { getRepository } from './repositoryService.js'

export function createLocalProjectBuildCommand(
  db: AppDatabase,
  repoId: string,
  requestedClientId?: unknown,
  ownerUserId?: string,
): FeishuAgentCommand {
  const repository = getRepository(db, repoId, ownerUserId)
  if (!repository.localBuildCommand) {
    throw unprocessable('请先在仓库配置中填写本地编译命令')
  }
  if (!repository.deviceAddress) {
    throw unprocessable('请先在仓库配置中填写设备地址')
  }
  if (!repository.deviceUploadCommand) {
    throw unprocessable('请先在仓库配置中填写设备上传指令')
  }

  const clientId = resolveCommandClientId(db, requestedClientId, ownerUserId)
  const payload = parseLocalProjectBuildPayload({
    repoId: repository.id,
    localPath: repository.localPath,
    buildCommand: repository.localBuildCommand,
    deviceType: repository.deviceType,
    uploadMethod: repository.deviceUploadMethod,
    deviceAddress: repository.deviceAddress,
    uploadCommand: repository.deviceUploadCommand,
  })
  return enqueueFeishuAgentCommand(db, 'local_build_upload', payload, clientId, ownerUserId)
}
