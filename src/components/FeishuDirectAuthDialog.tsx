import { KeyRound, ShieldCheck } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { FeishuConnectInput } from '../api'
import { useData } from '../store'
import { Field, Modal } from './ui'

export type FeishuDirectAuthMode = 'plugin' | 'token'

function initialAuthMode(): FeishuDirectAuthMode {
  return 'plugin'
}

function emptyForm(): FeishuConnectInput {
  return {
    accessToken: '',
    pluginId: '',
    pluginSecret: '',
    userKey: '',
    projectKey: 'rjcloud',
    defaultRepoId: '',
    requirementTypeKey: 'story',
    defectTypeKey: 'issue',
    defaultOwner: '飞书同步',
    closeTransitionId: '',
    webhookSecret: '',
  }
}

export function FeishuDirectAuthDialog({
  open,
  onClose,
}: {
  open: boolean
  onClose: () => void
}) {
  const { repositories, feishuIntegration, connectFeishu } = useData()
  const [authMode, setAuthMode] = useState<FeishuDirectAuthMode>(initialAuthMode)
  const [form, setForm] = useState<FeishuConnectInput>(emptyForm)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const initializedOpenRef = useRef(false)

  useEffect(() => {
    if (!open) {
      initializedOpenRef.current = false
      return
    }
    // Status polling and parent re-renders must not overwrite credentials the user is typing.
    if (initializedOpenRef.current) return
    initializedOpenRef.current = true
    const configuredMode =
      feishuIntegration.authMode === 'plugin' || feishuIntegration.authMode === 'token'
        ? feishuIntegration.authMode
        : initialAuthMode()
    setAuthMode(configuredMode)
    setForm({
      ...emptyForm(),
      pluginId: feishuIntegration.authMode === 'plugin' ? feishuIntegration.pluginId ?? '' : '',
      userKey: feishuIntegration.userKey ?? '',
      projectKey: feishuIntegration.projectKey ?? 'rjcloud',
      defaultRepoId: feishuIntegration.defaultRepoId ?? repositories[0]?.id ?? '',
      requirementTypeKey: feishuIntegration.requirementTypeKey ?? 'story',
      defectTypeKey: feishuIntegration.defectTypeKey ?? 'issue',
      defaultOwner: feishuIntegration.defaultOwner ?? '飞书同步',
      closeTransitionId: feishuIntegration.closeTransitionId ?? '',
    })
    setError('')
  }, [
    feishuIntegration.authMode,
    feishuIntegration.closeTransitionId,
    feishuIntegration.defaultOwner,
    feishuIntegration.defaultRepoId,
    feishuIntegration.defectTypeKey,
    feishuIntegration.pluginId,
    feishuIntegration.projectKey,
    feishuIntegration.requirementTypeKey,
    feishuIntegration.userKey,
    open,
    repositories,
  ])

  const update = (key: keyof FeishuConnectInput, value: string) => {
    setForm((current) => ({ ...current, [key]: value }))
  }

  const submit = async () => {
    const credentialMissing =
      authMode === 'plugin'
        ? !form.pluginId?.trim() || !form.pluginSecret?.trim() || !form.userKey?.trim()
        : !form.accessToken?.trim()
    if (
      credentialMissing ||
      !form.projectKey.trim() ||
      !form.defaultRepoId ||
      !form.requirementTypeKey.trim() ||
      !form.defectTypeKey.trim()
    ) {
      setError(
        authMode === 'plugin'
          ? '请填写 Plugin ID、Plugin Secret、User Key、项目标识、默认仓库和工作项类型 Key'
          : '请填写 OpenAPI 访问 Token、项目标识、默认仓库和工作项类型 Key',
      )
      return
    }

    setBusy(true)
    setError('')
    try {
      const input: FeishuConnectInput = {
        ...form,
        accessToken: authMode === 'token' ? form.accessToken : '',
        pluginId: authMode === 'plugin' ? form.pluginId : '',
        pluginSecret: authMode === 'plugin' ? form.pluginSecret : '',
      }
      await connectFeishu(input)
      onClose()
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : '飞书项目认证配置失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose()
      }}
      title={feishuIntegration.connected ? '更新飞书项目认证' : '绑定飞书项目认证'}
      subtitle="凭证只加密保存在平台服务端，不会回显到浏览器或写入前端代码"
      size="lg"
      footer={
        <>
          <span className="modal-footer-hint">
            <ShieldCheck size={15} /> 保存前会调用飞书 OpenAPI 校验项目和工作项类型权限
          </span>
          <div className="modal-footer-actions">
            <button className="btn btn-secondary" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button className="btn btn-primary" onClick={() => void submit()} disabled={busy}>
              {busy ? '正在校验…' : '保存并校验'}
            </button>
          </div>
        </>
      }
    >
      <div className="feishu-connect-form">
        <div className="feishu-auth-modes" role="tablist" aria-label="飞书项目认证方式">
          <button
            type="button"
            role="tab"
            aria-selected={authMode === 'plugin'}
            className={authMode === 'plugin' ? 'active' : ''}
            onClick={() => {
              setAuthMode('plugin')
              setError('')
            }}
          >
            <KeyRound size={14} /> Plugin ID / Secret
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={authMode === 'token'}
            className={authMode === 'token' ? 'active' : ''}
            onClick={() => {
              setAuthMode('token')
              setError('')
            }}
          >
            <ShieldCheck size={14} /> OpenAPI 访问 Token
          </button>
        </div>

        {authMode === 'plugin' ? (
          <>
            <div className="field-row">
              <Field
                label="Plugin ID"
                required
                hint="飞书项目开放平台插件构成中的 Plugin ID"
              >
                <input
                  value={form.pluginId ?? ''}
                  onChange={(event) => update('pluginId', event.target.value)}
                  placeholder="例如：MII_xxxxxxxx"
                  autoComplete="off"
                />
              </Field>
              <Field
                label="Plugin Secret"
                required
                hint={
                  feishuIntegration.authMode === 'plugin' && feishuIntegration.pluginSecretHint
                    ? `当前 ${feishuIntegration.pluginSecretHint}；更新时需重新填写`
                    : '插件密钥只加密保存在平台服务端'
                }
              >
                <input
                  type="password"
                  value={form.pluginSecret ?? ''}
                  onChange={(event) => update('pluginSecret', event.target.value)}
                  placeholder="Plugin Secret"
                  autoComplete="new-password"
                />
              </Field>
            </div>
            <Field
              label="User Key"
              required
              hint="Plugin Token 请求所需的飞书项目用户标识，可从 open_api 请求头 X-User-Key 获取"
            >
              <input
                value={form.userKey ?? ''}
                onChange={(event) => update('userKey', event.target.value)}
                placeholder="例如：7160509105839292444"
                autoComplete="off"
              />
            </Field>
          </>
        ) : (
          <>
            <Field
              label="OpenAPI 访问 Token（X-Plugin-Token）"
              required
              hint={
                feishuIntegration.authMode === 'token' && feishuIntegration.accessTokenHint
                  ? `当前 ${feishuIntegration.accessTokenHint}；过期后需重新获取`
                  : '从已登录飞书项目页面的 /open_api 请求头复制，不是浏览器 Cookie'
              }
            >
              <input
                type="password"
                value={form.accessToken ?? ''}
                onChange={(event) => update('accessToken', event.target.value)}
                placeholder="p-xxxxxxxx 或 u-xxxxxxxx"
                autoComplete="new-password"
              />
            </Field>
            <Field
              label="User Key（可选）"
              hint="如果 OpenAPI 请求头同时包含 X-User-Key，请一并填写"
            >
              <input
                value={form.userKey ?? ''}
                onChange={(event) => update('userKey', event.target.value)}
                placeholder="例如：7160509105839292444"
                autoComplete="off"
              />
            </Field>
          </>
        )}

        <div className="field-row">
          <Field label="项目标识" required hint="空间 URL 的 simple_name 或 project_key">
            <input
              value={form.projectKey}
              onChange={(event) => update('projectKey', event.target.value)}
              placeholder="rjcloud"
            />
          </Field>
          <Field label="默认仓库" required>
            <select
              value={form.defaultRepoId}
              onChange={(event) => update('defaultRepoId', event.target.value)}
            >
              <option value="">请选择仓库</option>
              {repositories.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <div className="field-row field-row-3">
          <Field label="需求类型 Key" required hint="标准需求为 story">
            <input
              value={form.requirementTypeKey}
              onChange={(event) => update('requirementTypeKey', event.target.value)}
              placeholder="story"
            />
          </Field>
          <Field label="缺陷类型 Key" required hint="标准缺陷为 issue">
            <input
              value={form.defectTypeKey}
              onChange={(event) => update('defectTypeKey', event.target.value)}
              placeholder="issue"
            />
          </Field>
          <Field label="默认负责人" hint="飞书未返回负责人时使用">
            <input
              value={form.defaultOwner ?? ''}
              onChange={(event) => update('defaultOwner', event.target.value)}
              placeholder="飞书同步"
            />
          </Field>
        </div>

        <div className="field-row">
          <Field
            label="关闭流转 ID（可选）"
            hint="留空时自动识别“已解决”并继续流转到“已关闭”；旧配置指向已解决时也会继续关闭"
          >
            <input
              value={form.closeTransitionId ?? ''}
              onChange={(event) => update('closeTransitionId', event.target.value)}
              placeholder="例如：123456"
              inputMode="numeric"
            />
          </Field>
          <Field
            label="回调 Token（可选）"
            hint={
              feishuIntegration.webhookConfigured
                ? '已配置；留空会保留当前 Token'
                : '插件监听事件中配置的 Callback Token'
            }
          >
            <input
              type="password"
              value={form.webhookSecret ?? ''}
              onChange={(event) => update('webhookSecret', event.target.value)}
              placeholder="事件订阅回调 Token"
              autoComplete="new-password"
            />
          </Field>
        </div>

        <div className="credential-note">
          <ShieldCheck size={16} />
          <div>
            <strong>{authMode === 'plugin' ? 'Plugin 认证说明' : 'OpenAPI Token 获取方式'}</strong>
            <p>
              {authMode === 'plugin'
                ? '平台使用 Plugin ID 和 Secret 换取短期 Plugin Token，再携带 User Key 读取需求与缺陷。适合长期部署，Secret 不出服务端。'
                : '登录飞书项目后打开开发者工具 → Network → 筛选 /open_api → 复制请求头 X-Plugin-Token。该 Token 会过期，适合临时排障或已有稳定 Token 的场景。'}
            </p>
          </div>
        </div>

        {error && <div className="form-error">{error}</div>}
      </div>
    </Modal>
  )
}
