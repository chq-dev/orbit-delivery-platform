import {
  AlertTriangle,
  CheckCircle2,
  CloudDownload,
  Link2,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Unplug,
} from 'lucide-react'
import { useState } from 'react'
import { useData } from '../store'
import { FeishuDirectAuthDialog } from './FeishuDirectAuthDialog'
import { StatusBadge } from './ui'

export function FeishuIntegrationCard() {
  const {
    repositories,
    feishuIntegration,
    testFeishu,
    syncFeishu,
    disconnectFeishu,
  } = useData()
  const [dialogOpen, setDialogOpen] = useState(false)
  const [busy, setBusy] = useState<'test' | 'sync' | 'disconnect' | null>(null)

  const runTest = async () => {
    setBusy('test')
    try {
      await testFeishu()
    } catch {
      // The data provider already reports the API error as a toast.
    } finally {
      setBusy(null)
    }
  }

  const runSync = async () => {
    setBusy('sync')
    try {
      await syncFeishu()
    } catch {
      // The data provider already reports the API error as a toast.
    } finally {
      setBusy(null)
    }
  }

  const disconnect = async () => {
    if (!window.confirm('确认解除飞书项目服务端认证？已同步到本地的工作项会保留。')) return
    setBusy('disconnect')
    try {
      await disconnectFeishu()
    } catch {
      // The data provider already reports the API error as a toast.
    } finally {
      setBusy(null)
    }
  }

  const connected = feishuIntegration.connected
  const directSync =
    connected &&
    (feishuIntegration.authMode === 'plugin' || feishuIntegration.authMode === 'token')
  const cliSync = connected && feishuIntegration.authMode === 'cli'
  const repository = repositories.find((item) => item.id === feishuIntegration.defaultRepoId)
  const status =
    connected && feishuIntegration.status === 'active'
      ? 'active'
      : connected
        ? 'warning'
        : 'pending'
  const statusLabel = connected
    ? cliSync
      ? 'CLI 同步'
      : feishuIntegration.authMode === 'plugin'
        ? 'Plugin 认证'
        : feishuIntegration.authMode === 'token'
          ? 'Token 认证'
          : feishuIntegration.status === 'active'
            ? '已绑定'
            : '连接异常'
    : '未绑定'

  return (
    <>
      <article className="card feishu-integration-card" id="feishu-integration">
        <div className="feishu-integration-head">
          <div className="feishu-integration-title">
            <span className="feishu-integration-logo">
              <Link2 size={18} />
            </span>
            <div>
              <h2>飞书项目服务端认证</h2>
              <p>支持 Plugin ID / Secret 长期认证，也支持 OpenAPI 访问 Token 临时认证。</p>
            </div>
          </div>
          <StatusBadge status={status} label={statusLabel} />
        </div>

        {connected ? (
          <div className="feishu-integration-body">
            <div className="feishu-integration-meta">
              <span>
                <small>项目标识</small>
                <strong>{feishuIntegration.projectKey}</strong>
              </span>
              <span>
                <small>认证方式</small>
                <strong>
                  {cliSync
                    ? 'Meegle CLI 外部同步'
                    : feishuIntegration.authMode === 'plugin'
                      ? 'Plugin ID / Secret'
                      : 'OpenAPI 访问 Token'}
                </strong>
              </span>
              {feishuIntegration.authMode === 'plugin' && (
                <span>
                  <small>Plugin ID</small>
                  <strong>{feishuIntegration.pluginId}</strong>
                </span>
              )}
              {feishuIntegration.authMode === 'token' && (
                <span>
                  <small>访问 Token</small>
                  <strong>{feishuIntegration.accessTokenHint || '已加密保存'}</strong>
                </span>
              )}
              <span>
                <small>工作项类型</small>
                <strong>
                  {feishuIntegration.requirementTypeKey} / {feishuIntegration.defectTypeKey}
                </strong>
              </span>
              <span>
                <small>默认仓库</small>
                <strong>{repository?.name ?? feishuIntegration.defaultRepoId}</strong>
              </span>
              <span>
                <small>最近同步</small>
                <strong>{feishuIntegration.lastSyncAt || '尚未同步'}</strong>
              </span>
            </div>
            <div className="feishu-integration-status-row">
              <span className={feishuIntegration.lastSyncStatus === 'failed' ? 'is-error' : ''}>
                {feishuIntegration.lastSyncStatus === 'failed' ? (
                  <AlertTriangle size={14} />
                ) : (
                  <CheckCircle2 size={14} />
                )}
                {feishuIntegration.lastSyncMessage || '等待首次同步'}
              </span>
              <code>{cliSync ? 'meegle workitem query' : feishuIntegration.eventPath}</code>
            </div>
            {cliSync && (
              <div className="feishu-integration-status-row">
                <span>
                  <CheckCircle2 size={14} /> 当前数据来自 Meegle CLI；也可配置 Plugin 或 Token 让服务端直接同步
                </span>
              </div>
            )}
          </div>
        ) : (
          <div className="feishu-integration-empty">
            <ShieldCheck size={17} />
            <div>
              <strong>尚未配置服务端认证</strong>
              <p>使用 Plugin ID / Secret 或 OpenAPI 访问 Token 后，服务端可直接同步需求和缺陷。</p>
            </div>
          </div>
        )}

        <div className="feishu-integration-actions">
          <button
            className="btn btn-primary"
            onClick={() => setDialogOpen(true)}
            disabled={busy !== null}
          >
            <Settings2 size={15} /> {directSync ? '更新服务端认证' : '配置服务端认证'}
          </button>
          <button
            className="btn btn-secondary"
            onClick={runTest}
            disabled={!directSync || busy !== null}
          >
            <RefreshCw size={15} className={busy === 'test' ? 'spin' : ''} /> 测试连接
          </button>
          <button
            className="btn btn-secondary"
            onClick={runSync}
            disabled={!connected || busy !== null}
          >
            <CloudDownload size={15} className={busy === 'sync' ? 'spin' : ''} /> 同步工作项
          </button>
          {directSync && (
            <button
              className="text-btn feishu-disconnect"
              onClick={disconnect}
              disabled={busy !== null}
            >
              <Unplug size={14} /> 解除认证
            </button>
          )}
        </div>
      </article>

      <FeishuDirectAuthDialog open={dialogOpen} onClose={() => setDialogOpen(false)} />
    </>
  )
}
