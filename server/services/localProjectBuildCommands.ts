import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DeviceType, DeviceUploadMethod } from '../domain/types.js'

export type LocalProjectScope = 'web' | 'lua'

export interface LocalProjectCommandPlan {
  buildCommand: string
  uploadCommand: string
  scopes: LocalProjectScope[]
  env: Record<string, string>
  source: 'manual' | 'project' | 'mixed'
}

interface PackageManifest {
  scripts?: Record<string, string>
}

interface UploadScriptPlan {
  command: string
  env: Record<string, string>
}

const PRODUCT_SCRIPTS: Record<
  DeviceType,
  { build: string; luaUpload: string; webUpload: string }
> = {
  AC: { build: 'tar:ac', luaUpload: 'myac', webUpload: 'myacweb' },
  AP: { build: 'tar:ap', luaUpload: 'myap', webUpload: 'myapweb' },
  SWITCH: { build: 'tar:switch', luaUpload: 'mysw', webUpload: 'myswweb' },
}

function readScripts(path: string): Record<string, string> | undefined {
  if (!existsSync(path)) return undefined
  try {
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as PackageManifest
    return manifest.scripts && typeof manifest.scripts === 'object'
      ? manifest.scripts
      : undefined
  } catch {
    return undefined
  }
}

function changedScopes(localPath: string): Set<LocalProjectScope> {
  const result = spawnSync(
    'git',
    ['-C', localPath, 'status', '--porcelain', '--untracked-files=all'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  )
  const scopes = new Set<LocalProjectScope>()
  if (result.status !== 0) return scopes
  for (const line of (result.stdout ?? '').split('\n')) {
    if (!line.trim()) continue
    const path = line.slice(3).split(' -> ').at(-1)?.trim() ?? ''
    if (path.startsWith('web/')) scopes.add('web')
    if (path.startsWith('lua/')) scopes.add('lua')
  }
  return scopes
}

function selectedScopes(
  localPath: string,
  webScripts: Record<string, string> | undefined,
  luaScripts: Record<string, string> | undefined,
): LocalProjectScope[] {
  const changed = changedScopes(localPath)
  const scopes: LocalProjectScope[] = []
  if (webScripts && (!changed.size || changed.has('web'))) scopes.push('web')
  if (luaScripts && (!changed.size || changed.has('lua'))) scopes.push('lua')
  if (scopes.length > 0) return scopes
  if (changed.has('web') && webScripts) return ['web']
  if (changed.has('lua') && luaScripts) return ['lua']
  if (webScripts) scopes.push('web')
  if (luaScripts) scopes.push('lua')
  return scopes
}

function stripOption(
  command: string,
  name: string,
): { command: string; value?: string } {
  const pattern = new RegExp(
    `(?:^|\\s)--${name}(?:=(?:"([^"]*)"|'([^']*)'|(\\S+))|\\s+(?:"([^"]*)"|'([^']*)'|(\\S+)))`,
  )
  const match = command.match(pattern)
  if (!match) return { command }
  const value = match.slice(1).find((entry) => entry !== undefined)
  return {
    command: command.replace(pattern, ' ').replace(/\s+/g, ' ').trim(),
    value,
  }
}

function addressTarget(address: string): { ip: string; port: string } {
  const url = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`)
  return {
    ip: url.hostname.replace(/^\[|\]$/g, ''),
    port: url.port,
  }
}

function projectUploadScript(
  script: string | undefined,
  scriptName: string,
  address: { ip: string; port: string },
  credentials?: { username?: string; password?: string },
): UploadScriptPlan {
  if (!script) throw new Error(`项目未提供上传脚本 ${scriptName}`)
  if (!/^node\s+scripts\/update\.js(?:\s|$)/.test(script.trim())) {
    throw new Error(`项目上传脚本 ${scriptName} 不是受支持的 update.js 命令`)
  }
  let command = script.trim()
  const ip = stripOption(command, 'ip')
  command = ip.command
  const port = stripOption(command, 'port')
  command = port.command
  const password = stripOption(command, 'password')
  command = password.command
  const auth = stripOption(command, 'auth')
  command = auth.command
  const username = stripOption(command, 'username')
  command = username.command
  const devicePassword = credentials?.password || password.value
  const deviceUsername = credentials?.username || username.value
  if (
    !devicePassword &&
    !auth.value &&
    !process.env.DEVICE_PASSWORD &&
    !process.env.DEVICE_AUTH
  ) {
    throw new Error(`项目上传脚本 ${scriptName} 未提供设备凭据`)
  }
  const env: Record<string, string> = {
    DEVICE_IP: address.ip,
    DEVICE_PORT: address.port || port.value || '8080',
  }
  if (devicePassword) env.DEVICE_PASSWORD = devicePassword
  if (auth.value) env.DEVICE_AUTH = auth.value
  if (deviceUsername) env.DEVICE_USERNAME = deviceUsername
  return {
    command,
    env,
  }
}

function mergeUploadEnv(
  target: Record<string, string>,
  next: Record<string, string>,
): void {
  for (const [key, value] of Object.entries(next)) {
    if (target[key] !== undefined && target[key] !== value) {
      throw new Error(`项目上传脚本使用了不一致的 ${key}，请先统一本地脚本配置`)
    }
    target[key] = value
  }
}

export function resolveLocalProjectBuildCommands(input: {
  localPath: string
  deviceType: DeviceType
  uploadMethod: DeviceUploadMethod
  deviceAddress: string
  deviceUsername?: string
  devicePassword?: string
  buildCommand?: string
  uploadCommand?: string
}): LocalProjectCommandPlan {
  const explicitBuild = input.buildCommand?.trim() ?? ''
  const explicitUpload = input.uploadCommand?.trim() ?? ''
  if (explicitBuild && explicitUpload) {
    return {
      buildCommand: explicitBuild,
      uploadCommand: explicitUpload,
      scopes: [],
      env: {},
      source: 'manual',
    }
  }
  if (input.uploadMethod !== 'https') {
    throw new Error(
      '项目 package.json 自动上传仅支持 HTTPS；SSH 请配置显式上传指令',
    )
  }

  const webScripts = readScripts(join(input.localPath, 'web', 'package.json'))
  const luaScripts = readScripts(
    join(input.localPath, 'lua', 'tools', 'package.json'),
  )
  if (!webScripts && !luaScripts) {
    throw new Error(
      '未找到 web/package.json 或 lua/tools/package.json，无法解析项目编译命令',
    )
  }

  const product = PRODUCT_SCRIPTS[input.deviceType]
  const scopes = selectedScopes(input.localPath, webScripts, luaScripts)
  if (scopes.length === 0) {
    throw new Error('未找到可执行的 Web 或 Lua 项目编译脚本')
  }

  const address = addressTarget(input.deviceAddress)
  const buildParts: string[] = []
  const uploadParts: string[] = []
  const env: Record<string, string> = {}

  if (scopes.includes('web')) {
    if (!webScripts?.build)
      throw new Error('web/package.json 未提供 build 脚本')
    buildParts.push('cd web && yarn build')
    const upload = projectUploadScript(
      luaScripts?.[product.webUpload],
      `lua/tools:${product.webUpload}`,
      address,
      input.deviceUsername || input.devicePassword
        ? { username: input.deviceUsername, password: input.devicePassword }
        : undefined,
    )
    uploadParts.push(upload.command)
    mergeUploadEnv(env, upload.env)
  }
  if (scopes.includes('lua')) {
    if (!luaScripts?.[product.build]) {
      throw new Error(`lua/tools/package.json 未提供 ${product.build} 脚本`)
    }
    buildParts.push(`cd lua/tools && yarn ${product.build}`)
    const upload = projectUploadScript(
      luaScripts[product.luaUpload],
      `lua/tools:${product.luaUpload}`,
      address,
      input.deviceUsername || input.devicePassword
        ? { username: input.deviceUsername, password: input.devicePassword }
        : undefined,
    )
    uploadParts.push(upload.command)
    mergeUploadEnv(env, upload.env)
  }

  return {
    buildCommand: explicitBuild || buildParts.join(' && '),
    uploadCommand:
      explicitUpload ||
      (uploadParts.length > 0
        ? `cd lua/tools && ${uploadParts.join(' && ')}`
        : ''),
    scopes,
    env,
    source: explicitBuild || explicitUpload ? 'mixed' : 'project',
  }
}
