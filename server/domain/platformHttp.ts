import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Agent, setGlobalDispatcher } from 'undici'

export const DEFAULT_PLATFORM_CONNECT_TIMEOUT_MS = 30_000
export const DEFAULT_PLATFORM_KEEP_ALIVE_TIMEOUT_MS = 120_000
export const DEFAULT_PLATFORM_KEEP_ALIVE_MAX_TIMEOUT_MS = 600_000

export interface PlatformHttpConfig {
  ca?: Buffer
  serverName?: string
  connectTimeoutMs: number
  keepAliveTimeoutMs: number
  keepAliveMaxTimeoutMs: number
}

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback
}

export function platformHttpConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): PlatformHttpConfig {
  const caPath =
    env.PLATFORM_TLS_CA_PATH?.trim() || env.FEISHU_AGENT_TLS_CA_PATH?.trim()
  const serverName =
    env.PLATFORM_TLS_SERVER_NAME?.trim() || env.FEISHU_AGENT_TLS_SERVER_NAME?.trim()
  const keepAliveTimeoutMs = positiveInteger(
    env.PLATFORM_KEEP_ALIVE_TIMEOUT_MS,
    DEFAULT_PLATFORM_KEEP_ALIVE_TIMEOUT_MS,
  )
  return {
    ...(caPath ? { ca: readFileSync(resolve(caPath)) } : {}),
    ...(serverName ? { serverName } : {}),
    connectTimeoutMs: positiveInteger(
      env.PLATFORM_CONNECT_TIMEOUT_MS,
      DEFAULT_PLATFORM_CONNECT_TIMEOUT_MS,
    ),
    keepAliveTimeoutMs,
    keepAliveMaxTimeoutMs: Math.max(
      keepAliveTimeoutMs,
      DEFAULT_PLATFORM_KEEP_ALIVE_MAX_TIMEOUT_MS,
    ),
  }
}

export function configurePlatformHttpClient(
  env: NodeJS.ProcessEnv = process.env,
): PlatformHttpConfig {
  const config = platformHttpConfigFromEnv(env)
  setGlobalDispatcher(
    new Agent({
      connect: {
        ...(config.ca ? { ca: config.ca } : {}),
        ...(config.serverName ? { servername: config.serverName } : {}),
        timeout: config.connectTimeoutMs,
      },
      keepAliveTimeout: config.keepAliveTimeoutMs,
      keepAliveMaxTimeout: config.keepAliveMaxTimeoutMs,
    }),
  )
  return config
}
