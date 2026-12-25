import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  DEFAULT_PLATFORM_CONNECT_TIMEOUT_MS,
  DEFAULT_PLATFORM_KEEP_ALIVE_MAX_TIMEOUT_MS,
  DEFAULT_PLATFORM_KEEP_ALIVE_TIMEOUT_MS,
  configurePlatformHttpClient,
  platformHttpConfigFromEnv,
} from '../domain/platformHttp.js'

test('平台 HTTP 客户端默认使用较宽松的连接与保活超时', () => {
  const config = platformHttpConfigFromEnv({})
  assert.equal(config.ca, undefined)
  assert.equal(config.serverName, undefined)
  assert.equal(config.connectTimeoutMs, DEFAULT_PLATFORM_CONNECT_TIMEOUT_MS)
  assert.equal(config.keepAliveTimeoutMs, DEFAULT_PLATFORM_KEEP_ALIVE_TIMEOUT_MS)
  assert.equal(config.keepAliveMaxTimeoutMs, DEFAULT_PLATFORM_KEEP_ALIVE_MAX_TIMEOUT_MS)
})

test('平台 HTTP 客户端同时支持平台变量与旧代理 TLS 变量，并优先使用平台变量', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-platform-http-'))
  try {
    const first = join(dir, 'first.crt')
    const second = join(dir, 'second.crt')
    writeFileSync(first, 'CA-ONE')
    writeFileSync(second, 'CA-TWO')

    const legacy = platformHttpConfigFromEnv({
      FEISHU_AGENT_TLS_CA_PATH: first,
      FEISHU_AGENT_TLS_SERVER_NAME: 'legacy.local',
    })
    assert.equal(legacy.ca?.toString(), 'CA-ONE')
    assert.equal(legacy.serverName, 'legacy.local')

    const preferred = platformHttpConfigFromEnv({
      FEISHU_AGENT_TLS_CA_PATH: first,
      PLATFORM_TLS_CA_PATH: second,
      FEISHU_AGENT_TLS_SERVER_NAME: 'legacy.local',
      PLATFORM_TLS_SERVER_NAME: 'platform.local',
    })
    assert.equal(preferred.ca?.toString(), 'CA-TWO')
    assert.equal(preferred.serverName, 'platform.local')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('平台 HTTP 超时只接受正整数并忽略非法配置', () => {
  assert.equal(
    platformHttpConfigFromEnv({
      PLATFORM_CONNECT_TIMEOUT_MS: '45000',
      PLATFORM_KEEP_ALIVE_TIMEOUT_MS: '5000',
    }).connectTimeoutMs,
    45_000,
  )
  assert.equal(
    platformHttpConfigFromEnv({ PLATFORM_KEEP_ALIVE_TIMEOUT_MS: '5000' }).keepAliveTimeoutMs,
    5_000,
  )
  assert.equal(
    platformHttpConfigFromEnv({
      PLATFORM_CONNECT_TIMEOUT_MS: 'abc',
      PLATFORM_KEEP_ALIVE_TIMEOUT_MS: '0',
    }).connectTimeoutMs,
    DEFAULT_PLATFORM_CONNECT_TIMEOUT_MS,
  )
  assert.equal(
    platformHttpConfigFromEnv({ PLATFORM_KEEP_ALIVE_TIMEOUT_MS: '-1' }).keepAliveTimeoutMs,
    DEFAULT_PLATFORM_KEEP_ALIVE_TIMEOUT_MS,
  )
  assert.equal(
    platformHttpConfigFromEnv({ PLATFORM_KEEP_ALIVE_TIMEOUT_MS: '900000' }).keepAliveMaxTimeoutMs,
    900_000,
  )
})

test('配置的 CA 文件不存在时直接报错而不是关闭 TLS 校验', () => {
  assert.throws(
    () => platformHttpConfigFromEnv({ PLATFORM_TLS_CA_PATH: '/nonexistent/orbit-platform-ca.crt' }),
    /ENOENT/,
  )
})

test('配置平台 HTTP 客户端会安装全局 dispatcher 并返回同一份配置', () => {
  const config = configurePlatformHttpClient({ PLATFORM_CONNECT_TIMEOUT_MS: '21000' })
  assert.equal(config.connectTimeoutMs, 21_000)
  assert.equal(config.keepAliveTimeoutMs, DEFAULT_PLATFORM_KEEP_ALIVE_TIMEOUT_MS)
})
