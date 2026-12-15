import {
  AlertTriangle,
  CheckCircle2,
  Clipboard,
  ExternalLink,
  Laptop,
  LoaderCircle,
  LogIn,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  WifiOff,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../api'
import {
  discoverLocalFeishuAgentClientId,
  reconnectLocalFeishuAgent,
  rememberLocalFeishuAgentClientId,
} from '../localAgentDiscovery'
import {
  enqueueFeishuAgentCommand,
  fetchFeishuAgentStatus,
  setLocalFeishuAgentPairingTarget,
} from '../feishuAgent'
import { useData } from '../store'
import type { FeishuAgentPairingSummary, Repository } from '../types'
import { FeishuDirectAuthDialog } from './FeishuDirectAuthDialog'
import { StatusBadge } from './ui'

type BusyAction = 'refresh' | 'path' | 'pairing' | 'reconnect' | 'login' | 'mcpLogin' | 'sync' | 'rotate' | null

function isBasicComponentRepository(repository: Repository): boolean {
  return repository.name.trim().toLowerCase() === 'basic-component-cloud' ||
    repository.url.toLowerCase().includes('/basic-component-cloud')
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

function resolveInstallerUrls(): { platformBaseUrl: string; downloadBaseUrl: string } {
  const browserOrigin = window.location.origin
  const apiBase = import.meta.env.VITE_API_BASE?.trim() ?? ''
  const proxyTarget = import.meta.env.DEV
    ? import.meta.env.VITE_API_PROXY_TARGET?.trim() ?? ''
    : ''
  const defaultDevApiUrl = window.location.protocol === 'https:'
    ? 'https://127.0.0.1:8787'
    : 'http://localhost:8787'
  const platformCandidate = /^https?:\/\//i.test(apiBase)
    ? apiBase
    : proxyTarget || (import.meta.env.DEV ? defaultDevApiUrl : browserOrigin)
  try {
    return {
      platformBaseUrl: new URL(platformCandidate).origin,
      downloadBaseUrl: browserOrigin,
    }
  } catch {
    return { platformBaseUrl: browserOrigin, downloadBaseUrl: browserOrigin }
  }
}

function formatRunTime(value: string | undefined): string {
  if (!value) return '尚未同步'
  const timestamp = Date.parse(value)
  if (Number.isNaN(timestamp)) return value
  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false })
}

export function FeishuLiveSyncCard() {
  const {
    repositories,
    feishuIntegration,
    feishuAgent,
    feishuAgentClients,
    selectedFeishuAgentClientId,
    localFeishuAgentClientId,
    localFeishuAgentProbe,
    feishuAgentLogin,
    feishuSyncToken,
    refreshFeishuAgent,
    refreshFeishuSyncToken,
    saveFeishuAgentRepoPaths,
    selectFeishuAgentClient,
    beginFeishuAgentLogin,
    syncFeishu,
    syncFeishuAgent,
    rotateFeishuSyncToken,
    notify,
  } = useData()
  const [busy, setBusy] = useState<BusyAction>(null)
  const [error, setError] = useState('')
  const [repoPath, setRepoPath] = useState('')
  const [pairings, setPairings] = useState<FeishuAgentPairingSummary[]>([])
  const [pairingPanelOpen, setPairingPanelOpen] = useState(false)
  const [pairingBusyClientId, setPairingBusyClientId] = useState('')
  const [pairingsRefreshing, setPairingsRefreshing] = useState(false)
  const [directAuthOpen, setDirectAuthOpen] = useState(false)
  const [mcpLoginCommand, setMcpLoginCommand] = useState<{
    id: string
    clientId: string
  } | null>(null)

  const health = feishuAgent.health
  const agentConfigured = Boolean(health?.config.configured)
  const meegleAuthenticated = Boolean(health?.meegle.authenticated)
  const feishuMcp = health?.feishuMcp
  const meegleMcp = health?.meegleMcp
  const selectedClient = feishuAgentClients.find(
    (client) => client.clientId === selectedFeishuAgentClientId,
  )
  const basicComponentRepository = repositories.find(isBasicComponentRepository)
  const configuredRepoPath = basicComponentRepository
    ? selectedClient?.health?.config.repoPaths?.[basicComponentRepository.id]
    : undefined
  const localClientSelected = Boolean(
    localFeishuAgentClientId && selectedFeishuAgentClientId === localFeishuAgentClientId,
  )
  const localAgentReachable = Boolean(localFeishuAgentProbe?.reachable)
  const localAgentReachableForSelection = localClientSelected && localAgentReachable
  const localPairingPending = Boolean(
    localAgentReachableForSelection && localFeishuAgentProbe?.pendingApproval,
  )
  const platformHeartbeatStale = localAgentReachableForSelection && !feishuAgent.online
  const localReconnectRequired = Boolean(
    localAgentReachableForSelection && (localPairingPending || !feishuAgent.online),
  )
  const directAuthMode =
    feishuIntegration.authMode === 'plugin' || feishuIntegration.authMode === 'token'
      ? feishuIntegration.authMode
      : undefined
  const directSyncReady = Boolean(feishuIntegration.connected && directAuthMode)
  const agentSyncReady = feishuAgent.online && agentConfigured && meegleAuthenticated
  const ready = directSyncReady || agentSyncReady
  const { platformBaseUrl, downloadBaseUrl } = resolveInstallerUrls()
  const installerUrl = `${downloadBaseUrl}/downloads/install-orbit-agent-macos.sh`
  const installCommand =
    `curl --fail --silent --show-error --location ${shellQuote(installerUrl)} ` +
    `--output /tmp/install-orbit-agent-macos.sh && ` +
    `/bin/bash /tmp/install-orbit-agent-macos.sh ${shellQuote(platformBaseUrl)} ${shellQuote(downloadBaseUrl)}`
  const meegleInstallCommand =
    'npm install -g @lark-project/meegle@1.0.27 && meegle config set host project.feishu.cn'
  const lastRun = health?.lastRun
  const directSyncFailed = feishuIntegration.lastSyncStatus === 'failed'
  const lastRunFailed = directAuthMode
    ? directSyncFailed
    : lastRun?.status === 'failed' || directSyncFailed
  const lastRunAt = directAuthMode
    ? feishuIntegration.lastSyncAt ?? lastRun?.at
    : lastRun?.at ?? feishuIntegration.lastSyncAt
  const lastRunError = directAuthMode
    ? feishuIntegration.lastSyncMessage
    : lastRun?.error ?? feishuIntegration.lastSyncMessage
  const status = ready
    ? 'active'
    : selectedFeishuAgentClientId && feishuAgent.online && agentConfigured
      ? 'pending'
      : 'warning'
  const statusLabel = directSyncReady
    ? directAuthMode === 'plugin'
      ? 'Plugin 认证就绪'
      : 'OpenAPI Token 就绪'
    : !selectedFeishuAgentClientId
    ? localFeishuAgentClientId
      ? '未选择执行客户端'
      : '当前 Mac 尚未登记代理'
    : ready
      ? '自动同步就绪'
      : localPairingPending
        ? '本机代理在线 · 等待平台批准'
        : platformHeartbeatStale
          ? '本机代理在线 · 平台未连通'
          : !feishuAgent.online
          ? '同步代理离线'
          : !agentConfigured
            ? '等待绑定密钥'
            : '等待飞书授权'

  useEffect(() => {
    if (!basicComponentRepository) return
    setRepoPath(configuredRepoPath || '')
  }, [basicComponentRepository?.id, basicComponentRepository?.localPath, configuredRepoPath])

  const run = async (action: BusyAction, operation: () => Promise<unknown>) => {
    setBusy(action)
    setError('')
    try {
      await operation()
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : '操作失败，请稍后重试')
    } finally {
      setBusy(null)
    }
  }

  const copy = async (value: string, title: string) => {
    try {
      await navigator.clipboard.writeText(value)
      notify(title, '已复制到剪贴板', 'success')
    } catch {
      notify('复制失败', '浏览器未授予剪贴板权限，请手动选择内容', 'warning')
    }
  }

  const refresh = () =>
    run('refresh', async () => {
      await Promise.all([refreshFeishuAgent(), refreshFeishuSyncToken()])
    })

  const refreshPairings = async () => {
    setPairingsRefreshing(true)
    try {
      setPairings(await api.getFeishuAgentPairings())
    } finally {
      setPairingsRefreshing(false)
    }
  }

  useEffect(() => {
    if (!pairingPanelOpen) return
    const timer = window.setInterval(() => {
      void api.getFeishuAgentPairings().then(setPairings).catch(() => undefined)
    }, 5_000)
    return () => window.clearInterval(timer)
  }, [pairingPanelOpen])

  useEffect(() => {
    if (!mcpLoginCommand) return
    let cancelled = false
    let timer: number | undefined

    const poll = async () => {
      try {
        const status = await fetchFeishuAgentStatus(mcpLoginCommand.clientId)
        if (cancelled) return
        const command = status.commands.find((entry) => entry.id === mcpLoginCommand.id)
        if (status.health?.feishuMcp?.authenticated) {
          setMcpLoginCommand(null)
          await refreshFeishuAgent(true)
          notify('Feishu MCP 已登录', '现在可以在本机代理上调用飞书文档、Wiki 和 IM 接口', 'success')
          return
        }
        if (command?.status === 'failed') {
          setError(command.error || 'Feishu MCP 登录未完成，请检查授权页面后重试')
          setMcpLoginCommand(null)
          return
        }
        if (
          command?.status === 'succeeded' &&
          (command.result as { authenticated?: unknown } | undefined)?.authenticated === true
        ) {
          setMcpLoginCommand(null)
          await refreshFeishuAgent(true)
          notify('Feishu MCP 已登录', '飞书登录状态已更新', 'success')
          return
        }
      } catch {
        // Keep waiting through brief network interruptions while the local OAuth flow is open.
      }
      if (!cancelled) timer = window.setTimeout(() => void poll(), 3_000)
    }

    void poll()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [mcpLoginCommand, notify, refreshFeishuAgent])

  const togglePairingPanel = () => {
    const opening = !pairingPanelOpen
    setPairingPanelOpen(opening)
    if (opening) {
      void run('pairing', refreshPairings)
    }
  }

  const approvePairingRequest = async (pairing: FeishuAgentPairingSummary) => {
    const path = basicComponentRepository ? repoPath.trim() : ''
    if (path && !path.startsWith('/')) throw new Error('本机仓库路径必须是绝对路径')
    const repoPaths = path && basicComponentRepository
      ? { [basicComponentRepository.id]: path }
      : {}
    if (!window.confirm(
      `确认绑定当前客户端？\n\n设备：${pairing.machineName}（${pairing.clientName}）\n校验码：${pairing.verificationCode}\n\n平台会将专属密钥加密发送给此客户端。`,
    )) return

    setPairingBusyClientId(pairing.clientId)
    try {
      await api.approveFeishuAgentPairing(pairing.clientId, repoPaths)
      rememberLocalFeishuAgentClientId(pairing.clientId)
      await selectFeishuAgentClient(pairing.clientId)
      await refreshPairings()
      notify(
        '客户端绑定已批准',
        `${pairing.machineName} 正在领取本机配置，完成后会出现在执行客户端列表中`,
        'info',
      )
    } finally {
      setPairingBusyClientId('')
    }
  }

  const approvePairing = (pairing: FeishuAgentPairingSummary) =>
    run('pairing', () => approvePairingRequest(pairing))

  const bindCurrentMac = () =>
    run('reconnect', async () => {
      let reconnectResult: Awaited<ReturnType<typeof reconnectLocalFeishuAgent>> | undefined
      try {
        reconnectResult = await reconnectLocalFeishuAgent()
      } catch (reconnectError) {
        const message = reconnectError instanceof Error ? reconnectError.message : String(reconnectError)
        // Older agents do not expose /reconnect yet. Fall back to the existing
        // pairing endpoint, which requests a fresh heartbeat through polling.
        if (!/HTTP 404|not_found/i.test(message)) throw reconnectError
        await setLocalFeishuAgentPairingTarget(platformBaseUrl)
      }

      const clientId =
        reconnectResult?.clientId ||
        (await discoverLocalFeishuAgentClientId(true))
      if (!clientId) {
        setPairingPanelOpen(true)
        await refreshPairings()
        throw new Error('无法读取当前 Mac 代理的登记信息。若 18787 已被占用但健康检查无响应，请先恢复现有代理，再重试绑定。')
      }
      rememberLocalFeishuAgentClientId(clientId)

      if (!reconnectResult?.connected || reconnectResult.pendingApproval) {
        let pairing: FeishuAgentPairingSummary | undefined
        for (let attempt = 0; attempt < 30; attempt += 1) {
          const currentPairings = await api.getFeishuAgentPairings()
          setPairings(currentPairings)
          pairing = currentPairings.find((item) => item.clientId === clientId)
          if (pairing) break
          await new Promise((resolve) => window.setTimeout(resolve, 500))
        }
        if (pairing?.status === 'pending') {
          setPairingPanelOpen(true)
          await approvePairingRequest(pairing)
        }
      }

      for (let attempt = 0; attempt < 16; attempt += 1) {
        if (attempt === 1 || attempt === 3) {
          try {
            reconnectResult = await reconnectLocalFeishuAgent()
          } catch {
            // Older agents send their heartbeat on their own polling interval.
          }
        }
        await refreshFeishuAgent(true)
        const status = await fetchFeishuAgentStatus(clientId).catch(() => undefined)
        if (status?.online) {
          await selectFeishuAgentClient(clientId)
          notify(
            '当前 Mac 已连接平台',
            `${status.health?.config.clientName ?? clientId} 已恢复在线，可以继续交付`,
            'success',
          )
          return
        }
        await new Promise((resolve) => window.setTimeout(resolve, 1_000))
      }

      const diagnostics = [
        reconnectResult?.pendingApproval
          ? `客户端仍在等待平台批准${reconnectResult.verificationCode ? `（校验码 ${reconnectResult.verificationCode}）` : ''}`
          : '',
        reconnectResult?.lastHeartbeatError,
        reconnectResult?.lastPairingError,
      ].filter(Boolean)
      throw new Error(
        diagnostics.length > 0
          ? `本机代理已运行，但平台仍无法确认在线：${diagnostics.join('；')}`
          : '本机代理已运行，但平台仍未收到心跳。请检查本机到平台的网络、代理和 TLS 证书后重试。',
      )
    })

  const saveRepoPath = () =>
    run('path', async () => {
      if (!basicComponentRepository) {
        throw new Error('平台仓库列表中找不到 basic-component-cloud')
      }
      const path = repoPath.trim()
      if (!path.startsWith('/')) throw new Error('本机仓库路径必须是绝对路径')
      await saveFeishuAgentRepoPaths({ [basicComponentRepository.id]: path })
      await refreshFeishuAgent(true)
      notify('本机仓库路径已保存', path)
    })

  const login = () => run('login', async () => beginFeishuAgentLogin())
  const loginFeishuMcp = () => run('mcpLogin', async () => {
    const clientId = selectedFeishuAgentClientId
    if (!clientId) throw new Error('请先选择要执行 Feishu MCP 登录的客户端')
    const status = await fetchFeishuAgentStatus(clientId)
    if (!status.online || !status.health) throw new Error('所选执行客户端离线，无法发起 Feishu MCP 登录')
    const mcp = status.health.feishuMcp
    if (!mcp?.enabled) throw new Error('当前客户端已禁用 Feishu MCP')
    if (!mcp.configured) {
      throw new Error('当前客户端尚未配置 Feishu MCP。请先在该 Mac 配置 ~/.lark-mcp/config.json 中的 appId 和 appSecret。')
    }
    if (!mcp.available) throw new Error(mcp.reason || '当前客户端的 Feishu MCP 命令不可用')
    if (mcp.authenticated) throw new Error('Feishu MCP 已登录，无需重复授权')
    const command = await enqueueFeishuAgentCommand('feishu_mcp_login_start', clientId)
    setMcpLoginCommand({ id: command.id, clientId })
    notify('请在执行客户端完成飞书登录', '系统会在所选客户端打开飞书授权流程；完成后页面会自动更新状态', 'info')
  })
  const sync = () => run('sync', () => (directSyncReady ? syncFeishu() : syncFeishuAgent(true)))
  const rotate = () =>
    run('rotate', async () => {
      if (!window.confirm('确认轮换平台同步密钥？旧密钥会立即失效。')) return
      await rotateFeishuSyncToken()
    })

  return (
    <article className="card feishu-live-card">
      <div className="feishu-live-head">
        <div className="feishu-live-title">
          <span className="feishu-live-icon"><Laptop size={17} /></span>
          <div>
            <h2>飞书实时同步</h2>
            <p>支持服务端 Plugin ID / Secret 或 OpenAPI 访问 Token 直连，也可由在线代理通过已登录的 Meegle CLI 拉取需求和缺陷。</p>
          </div>
        </div>
        <StatusBadge status={status} label={statusLabel} />
      </div>

      {feishuAgentClients.length > 0 && (
        <label className="feishu-agent-client-picker">
          <span>执行客户端</span>
          <select
            value={selectedFeishuAgentClientId ?? ''}
            onChange={(event) => void selectFeishuAgentClient(event.target.value)}
            aria-label="选择飞书同步执行客户端"
          >
            {!selectedFeishuAgentClientId && <option value="">请选择执行客户端</option>}
            {feishuAgentClients.map((client) => {
              const isLocalClient = client.clientId === localFeishuAgentClientId
              const localClientReachable = isLocalClient && localAgentReachable
              return (
                <option key={client.clientId} value={client.clientId}>
                  {client.clientName}
                  {isLocalClient
                    ? `（当前 Mac${localClientReachable ? ' · 本机在线' : ''}）`
                    : ''}
                  {client.machineName && client.machineName !== client.clientName
                    ? ` · ${client.machineName}`
                    : ''}{' '}
                  · {client.online ? '在线' : localClientReachable ? '平台心跳离线' : '离线'} ·{' '}
                  {client.clientId.slice(0, 8)}
                </option>
              )
            })}
          </select>
          <small>
            {!selectedClient
              ? '请选择要执行同步的机器；平台不会自动选择'
              : selectedClient.health?.config.repoPaths
              ? `仓库路径：${Object.entries(selectedClient.health.config.repoPaths)
                  .map(([repoId, path]) => `${repoId} → ${path}`)
                  .join('；')}`
              : '该客户端未上报仓库专属路径，将使用平台共享路径'}
          </small>
        </label>
      )}

      <div className="feishu-live-meta">
        <span>
          <small>认证方式</small>
          <strong className={directSyncReady || meegleAuthenticated ? 'is-ok' : 'is-warn'}>
            {directAuthMode === 'plugin'
              ? 'Plugin ID / Secret'
              : directAuthMode === 'token'
                ? 'OpenAPI 访问 Token'
                : meegleAuthenticated
                  ? 'Meegle CLI'
                  : '未配置'}
          </strong>
        </span>
        <span>
          <small>执行客户端</small>
          <strong className={directAuthMode || feishuAgent.online ? 'is-ok' : 'is-warn'}>
            {directAuthMode
              ? '服务端直连，无需执行客户端'
              : feishuAgent.checking
              ? '检测中…'
              : feishuAgent.online
                ? selectedClient
                  ? `${selectedClient.clientName}${selectedClient.clientId === localFeishuAgentClientId ? '（当前 Mac）' : ''}${selectedClient.machineName && selectedClient.machineName !== selectedClient.clientName ? ` (${selectedClient.machineName})` : ''}`
                  : '未选择'
                : selectedClient
                  ? `${selectedClient.clientName}${localAgentReachableForSelection ? '（当前 Mac · 本机在线）' : ''}`
                  : '未选择'}
          </strong>
        </span>
        <span>
          <small>Meegle 登录</small>
          <strong className={directAuthMode || meegleAuthenticated ? 'is-ok' : 'is-warn'}>
            {directAuthMode
              ? '服务端认证模式下无需 CLI'
              : !health?.meegle.available
              ? '未安装'
              : meegleAuthenticated
                ? '已授权'
                : '等待授权'}
          </strong>
        </span>
        <span>
          <small>飞书 MCP</small>
          <strong className={feishuMcp?.available ? 'is-ok' : 'is-warn'} title={feishuMcp?.reason}>
            {!feishuMcp?.enabled
              ? '已禁用'
              : !feishuMcp.configured
                ? '未配置'
                : !feishuMcp.available
                  ? '缺少 lark-mcp'
                  : feishuMcp.authenticated
                    ? '已授权'
                    : '未登录'}
          </strong>
        </span>
        <span>
          <small>Meegle MCP</small>
          <strong className={meegleMcp?.available ? 'is-ok' : 'is-warn'} title={meegleMcp?.reason}>
            {!meegleMcp?.enabled
              ? '已禁用'
              : !meegleMcp.configured
                ? '未配置'
                : !meegleMcp.available
                  ? '缺少 CLI'
                  : meegleAuthenticated
                    ? '已就绪'
                    : '已配置'}
          </strong>
        </span>
        <span>
          <small>全局同步凭据</small>
          <strong className={feishuSyncToken.configured ? 'is-ok' : 'is-warn'}>
            {feishuSyncToken.configured
              ? `${feishuSyncToken.hint ?? '已配置'} · ${feishuSyncToken.source === 'env' ? '服务器环境变量' : '平台生成'}`
              : '未配置（客户端可使用独立凭据）'}
          </strong>
        </span>
        <span>
          <small>代理绑定</small>
          <strong className={directAuthMode || agentConfigured ? 'is-ok' : 'is-warn'}>
            {directAuthMode
              ? '服务端认证，无需代理'
              : agentConfigured
                ? health?.config.platformBaseUrl
                : '未绑定'}
          </strong>
        </span>
        <span>
          <small>最近同步</small>
          <strong className={lastRunFailed ? 'is-warn' : ''}>
            {lastRunAt ? formatRunTime(lastRunAt) : '尚未同步'}
          </strong>
        </span>
      </div>

      <div className="feishu-live-note">
        <ShieldCheck size={15} />
        <span>
          Plugin Secret、OpenAPI Token 和飞书登录态都不会回显到页面。服务端凭证使用 AES-256-GCM 加密保存；Meegle MCP 提供实时需求/缺陷查询，飞书 MCP 提供文档/Wiki/IM 能力。
        </span>
        <code>平台中转 · 90 秒心跳</code>
      </div>

      {!directSyncReady && (localPairingPending || (!feishuAgent.online && !feishuAgent.checking)) && (
        <div className="feishu-live-offline">
          <WifiOff size={16} />
          <div>
            <strong>
              {localPairingPending
                ? '本机代理在线，等待平台批准'
                : platformHeartbeatStale
                  ? '本机代理在线，但平台未收到心跳'
                  : feishuAgent.lastSeenAt
                    ? '同步代理暂时离线'
                    : '尚未收到同步代理心跳'}
            </strong>
            <p>
              {localPairingPending
                ? `本机 127.0.0.1:18787 可访问，但客户端尚未获批${localFeishuAgentProbe?.verificationCode ? `（校验码 ${localFeishuAgentProbe.verificationCode}）` : ''}。点击下方“一键重连当前 Mac”会自动批准绑定并立即触发心跳。`
                : platformHeartbeatStale
                  ? localFeishuAgentProbe?.lastHeartbeatError
                    ? `本机 127.0.0.1:18787 可访问；最近一次上报平台失败：${localFeishuAgentProbe.lastHeartbeatError}。点击下方“一键重连当前 Mac”会立即重试。`
                    : localFeishuAgentProbe?.lastPairingError
                      ? `本机 127.0.0.1:18787 可访问；最近一次客户端登记失败：${localFeishuAgentProbe.lastPairingError}。点击下方“一键重连当前 Mac”会立即重试。`
                      : '本机 127.0.0.1:18787 可访问，但平台端尚未收到心跳。点击下方“一键重连当前 Mac”会立即重试；若仍失败，请检查本机到平台的网络、代理和 TLS 证书。'
                  : localFeishuAgentClientId
                    ? '已检测到当前 Mac 上的代理。点击“绑定当前 Mac”完成登记并建立心跳。'
                    : feishuAgent.lastSeenAt
                      ? `最近心跳：${formatRunTime(feishuAgent.lastSeenAt)}。请确认 launchd 服务仍在运行，恢复后页面会自动上线。`
                      : '本机代理运行后，点击“绑定当前 Mac”即可在浏览器中登记，无需手动运行 npm 命令。首次使用仍需安装一次 Mac 执行代理；浏览器不能代替 macOS 安装或启动本机程序。'}
            </p>
          </div>
          {!localFeishuAgentClientId && (
            <div className="feishu-live-offline-actions">
              <a className="btn btn-secondary btn-xs" href={installerUrl} download>
                下载 Mac 安装脚本
              </a>
              <button className="btn btn-secondary btn-xs" onClick={() => void copy(installCommand, '安装命令已复制')}>
                <Clipboard size={12} /> 复制安装命令
              </button>
            </div>
          )}
        </div>
      )}

      {localClientSelected && feishuAgent.online && basicComponentRepository && (
        <div className="feishu-local-repo-path">
          <label>
            <span>basic-component-cloud 本机仓库路径</span>
            <input
              value={repoPath}
              onChange={(event) => setRepoPath(event.target.value)}
              placeholder="/Users/用户名/.../basic-component-cloud"
              aria-label="basic-component-cloud 本机仓库路径"
            />
          </label>
          <small>
            {basicComponentRepository
              ? `仓库标识：${basicComponentRepository.id}。填写后优先使用该 Mac 路径；留空时代理会按 Git 地址查找常用工作区，找不到再回退服务器临时检出。路径只写入当前 Mac 的代理。`
              : '平台仓库列表中找不到 basic-component-cloud。'}
          </small>
          {agentConfigured && (
            <button
              className="btn btn-secondary btn-xs"
              onClick={() => void saveRepoPath()}
              disabled={busy !== null || !basicComponentRepository}
            >
              {busy === 'path' ? <LoaderCircle size={13} className="spin" /> : <Save size={13} />}
              保存本机路径
            </button>
          )}
        </div>
      )}

      {pairingPanelOpen && (
        <div className="feishu-agent-pairing-panel">
          <div className="feishu-agent-pairing-head">
            <div>
              <strong>添加执行客户端</strong>
              <p>本机代理主动向平台申请绑定，浏览器无需访问 Mac 的本地端口。</p>
            </div>
            <button
              className="btn btn-secondary btn-xs"
              onClick={() => void run('pairing', refreshPairings)}
              disabled={pairingsRefreshing || busy !== null}
            >
              <RefreshCw size={13} className={pairingsRefreshing ? 'spin' : ''} />
              刷新申请
            </button>
          </div>

          {basicComponentRepository ? (
            <label className="feishu-agent-pairing-path">
              <span>本机仓库路径（可选）</span>
              <input
                value={repoPath}
                onChange={(event) => setRepoPath(event.target.value)}
                placeholder="留空则自动查找 Mac 上已有仓库"
                aria-label="待绑定客户端的 basic-component-cloud 本机路径"
              />
              <small>
                登记后优先使用该 Mac 路径；留空时先自动查找已有工作区，找不到再由服务器临时检出。
              </small>
            </label>
          ) : (
            <div className="feishu-agent-pairing-empty">
              先绑定客户端，之后可在“代码仓库”添加 basic-component-cloud。
            </div>
          )}

          {pairings.length === 0 ? (
            <div className="feishu-agent-pairing-empty">
              尚无待绑定申请。已运行的 Mac 代理会自动申请；点击“绑定当前 Mac”后可确认设备和校验码。
            </div>
          ) : (
            <div className="feishu-agent-pairing-list">
              {pairings.map((pairing) => (
                <div className="feishu-agent-pairing-row" key={pairing.clientId}>
                  <div>
                    <strong>{pairing.clientName}</strong>
                    <span>{pairing.machineName} · ID {pairing.clientId.slice(0, 8)}</span>
                    <small>校验码 {pairing.verificationCode} · 到期 {formatRunTime(pairing.expiresAt)}</small>
                  </div>
                  {pairing.status === 'approved' ? (
                    <span className="feishu-agent-pairing-approved">等待客户端接入</span>
                  ) : (
                    <button
                      className="btn btn-primary btn-xs"
                      onClick={() => void approvePairing(pairing)}
                      disabled={busy !== null}
                    >
                      {pairingBusyClientId === pairing.clientId
                        ? <LoaderCircle size={13} className="spin" />
                        : <CheckCircle2 size={13} />}
                      批准并绑定
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          <small className="feishu-agent-pairing-security">
            批准前请确认机器名和校验码与本机代理输出一致；同步密钥只会加密后发给申请它的客户端。
          </small>
        </div>
      )}

      {feishuAgentLogin.challenge && (
        <div className="feishu-login-challenge">
          <div>
            <strong><LogIn size={15} /> 完成 Meegle CLI 飞书授权</strong>
            <p>在浏览器打开授权链接，确认后输入下方用户码。页面会自动轮询并触发首次同步。</p>
          </div>
          <div className="feishu-login-code">
            <a href={feishuAgentLogin.challenge.verificationUriComplete} target="_blank" rel="noreferrer">
              打开飞书授权 <ExternalLink size={12} />
            </a>
            <code>{feishuAgentLogin.challenge.userCode}</code>
            <button
              className="btn btn-secondary btn-xs"
              onClick={() => void copy(feishuAgentLogin.challenge?.userCode ?? '', '用户码已复制')}
            >
              <Clipboard size={12} /> 复制用户码
            </button>
          </div>
          <small className={feishuAgentLogin.error ? 'is-error' : ''}>
            {feishuAgentLogin.error
              ? feishuAgentLogin.error
              : feishuAgentLogin.polling
                ? '正在等待飞书授权完成…'
                : '授权完成后会自动同步'}
          </small>
        </div>
      )}

      {error && (
        <div className="feishu-live-warning">
          <AlertTriangle size={15} />
          <span>{error}</span>
        </div>
      )}

      {!directSyncReady && !localFeishuAgentClientId && feishuAgentClients.length > 0 && (
        <div className="feishu-live-warning">
          <AlertTriangle size={15} />
          <span>
            当前选择的执行客户端不在这台 Mac 上。点击“绑定当前 Mac”可加入已运行的本机代理；需要登录后自动运行时，再安装自启动服务。
          </span>
        </div>
      )}

      {lastRunFailed && lastRunError && (
        <div className="feishu-live-warning">
          <AlertTriangle size={15} />
          <span>{lastRunError}</span>
        </div>
      )}

      {!directSyncReady && feishuAgent.online && agentConfigured && health?.meegle.available === false && (
        <div className="feishu-live-warning">
          <AlertTriangle size={15} />
          <span>当前 Mac 未安装 Meegle CLI。安装并配置后，点击“重新检测”再开始飞书授权。</span>
          <button
            className="btn btn-secondary btn-xs"
            onClick={() => void copy(meegleInstallCommand, 'Meegle CLI 安装命令已复制')}
          >
            <Clipboard size={12} /> 复制安装命令
          </button>
        </div>
      )}

      {mcpLoginCommand && (
        <div className="feishu-login-challenge">
          <div>
            <strong><LogIn size={15} /> 正在等待 Feishu MCP 登录</strong>
            <p>请在所选执行客户端打开的浏览器中完成飞书授权，完成后页面会自动刷新状态。</p>
          </div>
          <small>授权会话只保存在该客户端本机。</small>
        </div>
      )}

      {selectedClient?.online && feishuMcp?.enabled && !feishuMcp.configured && (
        <div className="feishu-live-warning">
          <AlertTriangle size={15} />
          <span>
            Feishu MCP 尚未配置。请在所选执行客户端配置 <code>~/.lark-mcp/config.json</code> 的 <code>appId</code> 和 <code>appSecret</code>，再重新检测；应用密钥只需保存在本机。
          </span>
        </div>
      )}

      {selectedClient?.online && feishuMcp?.configured && feishuMcp.available && !feishuMcp.authenticated && !mcpLoginCommand && (
        <div className="feishu-live-warning">
          <AlertTriangle size={15} />
          <span>Feishu MCP 尚未登录。登录后才能使用飞书文档、Wiki 和 IM 接口。</span>
        </div>
      )}

      <div className="feishu-live-actions">
        <button className="btn btn-secondary" onClick={() => void refresh()} disabled={busy !== null}>
          <RefreshCw size={14} className={busy === 'refresh' || feishuAgent.checking ? 'spin' : ''} />
          重新检测
        </button>
        {(!localClientSelected || localReconnectRequired) && (
          <button className="btn btn-primary" onClick={() => void bindCurrentMac()} disabled={busy !== null}>
            {busy === 'reconnect'
              ? <LoaderCircle size={14} className="spin" />
              : localReconnectRequired
                ? <RefreshCw size={14} />
                : <Laptop size={14} />}
            {busy === 'reconnect'
              ? '正在重连并检测…'
              : localReconnectRequired
                ? '一键重连当前 Mac'
                : '绑定当前 Mac'}
          </button>
        )}
        <button className="btn btn-secondary" onClick={togglePairingPanel} disabled={busy !== null}>
          <Plus size={14} /> {pairingPanelOpen ? '收起客户端登记' : '添加其他客户端'}
        </button>
        <button
          className="btn btn-secondary"
          onClick={() => setDirectAuthOpen(true)}
          disabled={busy !== null}
        >
          <ShieldCheck size={14} /> {directSyncReady ? '更新服务端认证' : '配置 Plugin / Token'}
        </button>
        {feishuAgent.online && agentConfigured && health?.meegle.available && !meegleAuthenticated && (
          <button className="btn btn-primary" onClick={() => void login()} disabled={busy !== null}>
            {busy === 'login' ? <LoaderCircle size={14} className="spin" /> : <LogIn size={14} />}
            登录 Meegle CLI
          </button>
        )}
        {selectedClient?.online && feishuMcp?.enabled && !feishuMcp.authenticated &&
          (!feishuMcp.configured || feishuMcp.available) && (
          <button className="btn btn-primary" onClick={() => void loginFeishuMcp()} disabled={busy !== null || mcpLoginCommand !== null}>
            {busy === 'mcpLogin' || mcpLoginCommand ? <LoaderCircle size={14} className="spin" /> : <LogIn size={14} />}
            {mcpLoginCommand ? '等待登录完成' : feishuMcp.configured ? '登录 Feishu MCP' : '配置 Feishu MCP'}
          </button>
        )}
        {ready && (
          <button className="btn btn-primary" onClick={() => void sync()} disabled={busy !== null}>
            {busy === 'sync' ? <LoaderCircle size={14} className="spin" /> : <RefreshCw size={14} />}
            立即同步
          </button>
        )}
        {agentConfigured && feishuSyncToken.source !== 'env' && (
          <button className="btn btn-secondary" onClick={() => void rotate()} disabled={busy !== null}>
            <RotateCcw size={14} /> 轮换密钥
          </button>
        )}
        {ready && (
          <span className="feishu-live-ready">
            <CheckCircle2 size={14} /> {directSyncReady
              ? '服务端认证已就绪，可立即同步；自动同步由服务端调度执行'
              : '每 60 秒检查代理，距上次同步超过 10 分钟自动更新'}
          </span>
        )}
      </div>

      <FeishuDirectAuthDialog open={directAuthOpen} onClose={() => setDirectAuthOpen(false)} />
    </article>
  )
}
