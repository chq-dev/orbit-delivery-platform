import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  localAgentClientIdFromHealth,
  localAgentIsRegistered,
  localAgentProbeFromIdentity,
} from '../../src/localAgentDiscovery'
import type { FeishuAgentClientStatus } from '../../src/types'

test('本机代理健康响应只接受合法的客户端标识', () => {
  assert.equal(
    localAgentClientIdFromHealth({
      ok: true,
      config: { clientId: 'client-mac-harvey' },
    }),
    'client-mac-harvey',
  )
  assert.equal(
    localAgentClientIdFromHealth({ config: { clientId: '   ' } }),
    undefined,
  )
  assert.equal(
    localAgentClientIdFromHealth({ config: { clientId: '../other-client' } }),
    undefined,
  )
  assert.equal(localAgentClientIdFromHealth(null), undefined)
})

test('只有已注册到平台的本机客户端才能被自动选中', () => {
  const clients = [
    { clientId: 'client-local', online: true },
    { clientId: 'client-remote', online: true },
  ] as FeishuAgentClientStatus[]
  assert.equal(localAgentIsRegistered('client-local', clients), true)
  assert.equal(localAgentIsRegistered('client-missing', clients), false)
  assert.equal(localAgentIsRegistered(undefined, clients), false)
})

test('本机代理探测保留平台心跳失败诊断', () => {
  assert.deepEqual(
    localAgentProbeFromIdentity({
      ok: true,
      clientId: '069f91bb-client',
      lastHeartbeatAt: '2026-12-05T17:13:21.182Z',
      lastHeartbeatError: 'fetch failed（TLS 证书已过期（CERT_HAS_EXPIRED）；8.145.45.84；端口 443）',
    }),
    {
      clientId: '069f91bb-client',
      reachable: true,
      lastHeartbeatAt: '2026-12-05T17:13:21.182Z',
      lastHeartbeatError: 'fetch failed（TLS 证书已过期（CERT_HAS_EXPIRED）；8.145.45.84；端口 443）',
    },
  )
  assert.deepEqual(
    localAgentProbeFromIdentity({ config: { clientId: 'client-local' } }),
    {
      clientId: 'client-local',
      reachable: true,
      lastHeartbeatAt: undefined,
      lastHeartbeatError: undefined,
    },
  )
})

test('本机代理探测保留待批准客户端和校验码', () => {
  assert.deepEqual(
    localAgentProbeFromIdentity({
      ok: true,
      configured: true,
      clientId: 'client-pending',
      clientName: 'shinyadeMini.lan',
      platformBaseUrl: 'https://orbit.example.com',
      pendingApproval: true,
      verificationCode: 'E85B-8057-385F',
      lastHeartbeatAt: '2026-12-15T02:30:00.000Z',
      lastHeartbeatError: 'fetch failed',
      lastPairingError: 'waiting for approval',
    }),
    {
      clientId: 'client-pending',
      reachable: true,
      configured: true,
      pendingApproval: true,
      verificationCode: 'E85B-8057-385F',
      platformBaseUrl: 'https://orbit.example.com',
      lastHeartbeatAt: '2026-12-15T02:30:00.000Z',
      lastHeartbeatError: 'fetch failed',
      lastPairingError: 'waiting for approval',
    },
  )
})
