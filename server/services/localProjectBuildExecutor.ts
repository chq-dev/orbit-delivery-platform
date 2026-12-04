import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import {
  parseLocalProjectBuildPayload,
  type LocalProjectBuildResult,
  type LocalProjectBuildStepResult,
} from './localProjectBuildPayload.js'
import { resolveLocalProjectBuildCommands } from './localProjectBuildCommands.js'

interface ShellResult {
  stdout: string
  stderr: string
  exitCode: number
  timedOut: boolean
}

function shellInvocation(command: string): { executable: string; args: string[] } {
  if (process.platform === 'win32') {
    return {
      executable: process.env.ComSpec?.trim() || 'cmd.exe',
      args: ['/d', '/s', '/c', command],
    }
  }
  return {
    executable: process.env.SHELL?.trim() || '/bin/sh',
    args: ['-c', command],
  }
}

function truncateCommandOutput(value: string): string {
  const max = 5_000
  if (value.length <= max) return value
  return `…（已截断前 ${value.length - max} 个字符）\n${value.slice(-max)}`
}

function runShellCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<ShellResult> {
  return new Promise((resolve) => {
    const invocation = shellInvocation(command)
    const child = spawn(invocation.executable, invocation.args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const append = (current: string, chunk: unknown): string => {
      const next = `${current}${String(chunk)}`
      return next.length > 32 * 1024 * 1024 ? next.slice(-32 * 1024 * 1024) : next
    }
    const killChild = (): void => {
      if (process.platform !== 'win32' && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL')
          return
        } catch {
          // Fall back to the direct child when its process group has already exited.
        }
      }
      child.kill('SIGKILL')
    }
    const finish = (exitCode: number): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ stdout, stderr, exitCode, timedOut })
    }
    const timer = setTimeout(() => {
      timedOut = true
      killChild()
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => {
      stdout = append(stdout, chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr = append(stderr, chunk)
    })
    child.on('error', (error) => {
      stderr = append(stderr, `\n${error.message}`)
      finish(1)
    })
    child.on('close', (code, signal) => {
      finish(typeof code === 'number' ? code : signal ? 1 : 0)
    })
  })
}

async function runStep(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<LocalProjectBuildStepResult> {
  const startedAt = Date.now()
  const result = await runShellCommand(command, cwd, env, timeoutMs)
  return {
    command,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    durationMs: Date.now() - startedAt,
    stdout: truncateCommandOutput(result.stdout),
    stderr: truncateCommandOutput(result.stderr),
  }
}

export async function executeLocalProjectBuild(
  input: unknown,
  options: { buildTimeoutMs: number; uploadTimeoutMs: number },
): Promise<LocalProjectBuildResult> {
  const payload = parseLocalProjectBuildPayload(input)
  if (!payload.localPath) {
    throw new Error('执行客户端未配置该仓库的本地路径')
  }
  if (!existsSync(payload.localPath) || !statSync(payload.localPath).isDirectory()) {
    throw new Error(`客户端代码路径不存在或不是目录：${payload.localPath}`)
  }

  const plan = resolveLocalProjectBuildCommands({
    ...payload,
    deviceUsername: payload.deviceSpec?.username,
    devicePassword: payload.deviceSpec?.password,
  })
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...plan.env,
    ORBIT_REPO_ID: payload.repoId,
    ORBIT_LOCAL_PATH: payload.localPath,
    DEVICE_TYPE: payload.deviceType,
    DEVICE_ADDRESS: payload.deviceAddress,
    DEVICE_UPLOAD_METHOD: payload.uploadMethod,
    ORBIT_DEVICE_TYPE: payload.deviceType,
    ORBIT_DEVICE_ADDRESS: payload.deviceAddress,
    ORBIT_DEVICE_UPLOAD_METHOD: payload.uploadMethod,
  }
  const build = await runStep(
    plan.buildCommand,
    payload.localPath,
    env,
    options.buildTimeoutMs,
  )
  if (build.timedOut || build.exitCode !== 0) {
    return {
      ok: false,
      repoId: payload.repoId,
      localPath: payload.localPath,
      deviceType: payload.deviceType,
      uploadMethod: payload.uploadMethod,
      deviceAddress: payload.deviceAddress,
      commandSource: plan.source,
      projectScopes: plan.scopes,
      build,
      error: build.timedOut
        ? `本地编译超时（${Math.round(options.buildTimeoutMs / 1_000)} 秒）`
        : `本地编译失败（退出码 ${build.exitCode}）`,
      completedAt: new Date().toISOString(),
    }
  }

  const upload = await runStep(
    plan.uploadCommand,
    payload.localPath,
    env,
    options.uploadTimeoutMs,
  )
  const ok = !upload.timedOut && upload.exitCode === 0
  return {
    ok,
    repoId: payload.repoId,
    localPath: payload.localPath,
    deviceType: payload.deviceType,
    uploadMethod: payload.uploadMethod,
    deviceAddress: payload.deviceAddress,
    commandSource: plan.source,
    projectScopes: plan.scopes,
    build,
    upload,
    error: ok
      ? undefined
      : upload.timedOut
        ? `设备上传超时（${Math.round(options.uploadTimeoutMs / 1_000)} 秒）`
        : `设备上传失败（退出码 ${upload.exitCode}）`,
    completedAt: new Date().toISOString(),
  }
}
