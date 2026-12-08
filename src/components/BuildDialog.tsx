import {
  ArrowRight,
  CheckCircle2,
  Cloud,
  ExternalLink,
  Hammer,
  LoaderCircle,
  Play,
  ShieldCheck,
  Terminal,
  TriangleAlert,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { useData } from '../store'
import type {
  Account,
  BuildJobInfo,
  BuildTriggerResult,
  FeishuAgentCommand,
  LocalProjectBuildResult,
  ProjectBuild,
  Repository,
} from '../types'
import { Field, Modal } from './ui'

type BuildMode = 'jenkins' | 'local'

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function jenkinsSubpageUrl(baseUrl: string, subpath: string): string {
  if (!baseUrl.trim()) return ''
  try {
    const url = new URL(baseUrl)
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/${subpath.replace(/^\/+/, '')}`
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return ''
  }
}

function localBuildConfigured(repository: Repository | undefined): boolean {
  return Boolean(repository?.deviceAddress && repository.deviceAccountId)
}

function localResultFrom(command: FeishuAgentCommand): LocalProjectBuildResult | null {
  if (!command.result || typeof command.result !== 'object' || Array.isArray(command.result)) {
    return null
  }
  const localBuild = (command.result as Record<string, unknown>).localBuild
  if (!localBuild || typeof localBuild !== 'object' || Array.isArray(localBuild)) return null
  const result = localBuild as Partial<LocalProjectBuildResult>
  if (
    typeof result.ok !== 'boolean' ||
    !result.build ||
    typeof result.build !== 'object' ||
    typeof result.build.exitCode !== 'number' ||
    typeof result.build.durationMs !== 'number' ||
    typeof result.build.stdout !== 'string' ||
    typeof result.build.stderr !== 'string'
  ) {
    return null
  }
  return result as LocalProjectBuildResult
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds))
}

function durationLabel(milliseconds: number): string {
  if (milliseconds < 1_000) return `${milliseconds} ms`
  return `${(milliseconds / 1_000).toFixed(1)} s`
}

export function BuildDialog({
  account,
  repository,
  titlePrefix = '内部编译',
  onClose,
  onConfigureRepository,
  onBuildUpdated,
}: {
  account: Account | null
  repository?: Repository
  titlePrefix?: string
  onClose: () => void
  onConfigureRepository?: () => void
  onBuildUpdated?: (build: ProjectBuild) => void
}) {
  const { accounts, feishuAgentClients, selectedFeishuAgentClientId, notify } = useData()
  const [mode, setMode] = useState<BuildMode>('jenkins')
  const [job, setJob] = useState<BuildJobInfo | null>(null)
  const [values, setValues] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<BuildTriggerResult | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [localCommand, setLocalCommand] = useState<FeishuAgentCommand | null>(null)
  const [localResult, setLocalResult] = useState<LocalProjectBuildResult | null>(null)
  const [localError, setLocalError] = useState('')
  const [localStarting, setLocalStarting] = useState(false)
  const requestId = useRef(0)
  const localPollToken = useRef(0)
  const open = Boolean(account || repository)
  const configuredForLocalBuild = localBuildConfigured(repository)

  useEffect(() => {
    if (!open) {
      requestId.current += 1
      localPollToken.current += 1
      setJob(null)
      setValues({})
      setError('')
      setResult(null)
      setLoading(false)
      setStarting(false)
      setLocalCommand(null)
      setLocalResult(null)
      setLocalError('')
      setLocalStarting(false)
      return
    }
    setMode(!account && repository ? 'local' : 'jenkins')
  }, [account?.id, open, repository?.id])

  useEffect(() => {
    if (!account || !open || mode !== 'jenkins') {
      requestId.current += 1
      setJob(null)
      setValues({})
      setError('')
      setResult(null)
      setLoading(false)
      setStarting(false)
      return
    }

    const currentRequestId = ++requestId.current
    setJob(null)
    setValues({})
    setError('')
    setResult(null)
    setLoading(true)
    setStarting(false)
    void api
      .getBuildJob(account.id, selectedFeishuAgentClientId)
      .then((nextJob) => {
        if (currentRequestId !== requestId.current) return
        setJob(nextJob)
        setValues(
          Object.fromEntries(
            nextJob.parameters.map((parameter) => [parameter.name, parameter.defaultValue]),
          ),
        )
      })
      .catch((nextError: unknown) => {
        if (currentRequestId !== requestId.current) return
        setError(messageOf(nextError, '读取编译任务失败'))
      })
      .finally(() => {
        if (currentRequestId === requestId.current) setLoading(false)
      })
  }, [account, mode, open, reloadToken, selectedFeishuAgentClientId])

  if (!open) return null

  const selectedAgent =
    feishuAgentClients.find(
      (client) => client.clientId === selectedFeishuAgentClientId,
    ) ??
    feishuAgentClients.find((client) => client.online)
  const clientName = selectedAgent?.clientName
  const effectiveLocalPath =
    (repository ? selectedAgent?.health?.config.repoPaths?.[repository.id] : undefined) ||
    repository?.localPath ||
    '执行客户端仓库路径映射'
  const webUrl = account?.serviceUrl.trim() ?? ''
  const jobDisplayUrl = webUrl || result?.jobUrl || job?.jobUrl || ''
  const latestBuildUrl = jenkinsSubpageUrl(webUrl, 'lastBuild/')
  const queueOrHistoryUrl = latestBuildUrl || result?.queueUrl || ''
  const activeMode: BuildMode = repository ? mode : 'jenkins'
  const title =
    activeMode === 'local'
      ? localResult
        ? '本地编译与设备上传完成'
        : `启动本地编译${repository ? ` · ${repository.name}` : ''}`
      : result
        ? '编译任务已触发'
        : `${titlePrefix}${repository ? ` · ${repository.name}` : ''}${job ? ` · ${job.name}` : ''}`
  const subtitle =
    activeMode === 'local'
      ? configuredForLocalBuild
        ? `${effectiveLocalPath} · ${repository?.deviceType} · ${repository?.deviceUploadMethod.toUpperCase()} · ${repository?.deviceAddress}`
        : '请先补充远端设备地址和设备账号'
      : result
        ? `${result.jobName} 已进入 Jenkins 构建队列`
        : loading
          ? '正在连接 Jenkins 并读取构建参数'
          : `${repository ? `${repository.name} · ` : ''}确认本次工程编译参数后提交至 Jenkins`

  const close = () => {
    requestId.current += 1
    localPollToken.current += 1
    onClose()
  }

  const submitJenkins = async () => {
    if (!account || !job || starting) return
    const currentRequestId = requestId.current
    setStarting(true)
    setError('')
    try {
      const nextResult = await api.triggerBuild(
        account.id,
        values,
        selectedFeishuAgentClientId,
        repository?.id,
      )
      if (currentRequestId !== requestId.current) return
      setResult(nextResult)
      notify('项目编译已触发', `${nextResult.jobName} 已进入 Jenkins 构建队列`)
      if (nextResult.projectBuildId) {
        void api
          .getProjectBuild(nextResult.projectBuildId)
          .then((build) => onBuildUpdated?.(build))
          .catch(() => undefined)
      }
    } catch (nextError) {
      if (currentRequestId !== requestId.current) return
      setError(messageOf(nextError, '触发项目编译失败'))
    } finally {
      if (currentRequestId === requestId.current) setStarting(false)
    }
  }

  const pollLocalCommand = async (
    commandId: string,
    token: number,
    projectBuildId: string,
  ) => {
    let latest = localCommand
    while (token === localPollToken.current) {
      latest = await api.getAgentCommand(commandId)
      if (token !== localPollToken.current) return
      setLocalCommand(latest)
      if (latest.status !== 'pending' && latest.status !== 'running') break
      await wait(1_200)
    }
    if (token !== localPollToken.current) return
    setLocalStarting(false)
    const nextResult = latest ? localResultFrom(latest) : null
    if (nextResult) setLocalResult(nextResult)
    if (latest?.status === 'failed') {
      setLocalError(nextResult?.error || latest.error || '本地编译或设备上传失败')
      return
    }
    if (!nextResult) {
      setLocalError('执行客户端返回的本地编译结果格式不正确')
      return
    }
    if (nextResult.ok) {
      notify(
        '本地编译与设备上传完成',
        `${repository?.name ?? '项目'} 已上传至 ${nextResult.deviceAddress}`,
      )
    } else {
      setLocalError(nextResult.error || '本地编译或设备上传失败')
    }
    void api
      .getProjectBuild(projectBuildId)
      .then((build) => onBuildUpdated?.(build))
      .catch(() => undefined)
  }

  const submitLocalBuild = async () => {
    if (!repository || !configuredForLocalBuild || localStarting) return
    const token = ++localPollToken.current
    setLocalStarting(true)
    setLocalCommand(null)
    setLocalResult(null)
    setLocalError('')
    try {
      const started = await api.startLocalProjectBuild(
        repository.id,
        selectedFeishuAgentClientId,
      )
      if (token !== localPollToken.current) return
      setLocalCommand(started.command)
      onBuildUpdated?.(started.build)
      await pollLocalCommand(started.command.id, token, started.build.id)
    } catch (nextError) {
      if (token !== localPollToken.current) return
      setLocalStarting(false)
      setLocalError(messageOf(nextError, '启动本地编译失败'))
    }
  }

  const localRunning =
    localStarting ||
    localCommand?.status === 'pending' ||
    localCommand?.status === 'running'

  return (
    <Modal
      open
      onClose={close}
      title={title}
      subtitle={subtitle}
      size="md"
      footer={
        <>
          <span className="modal-footer-hint">
            <ShieldCheck size={15} />{' '}
            {activeMode === 'local'
              ? '指令由已授权执行客户端在本机仓库目录中运行'
              : '编译凭据仅由平台与受信执行客户端使用'}
            {' · '}
            {clientName ?? selectedFeishuAgentClientId ?? '自动选择在线客户端'}
          </span>
          <div className="modal-footer-actions">
            <button className="btn btn-secondary" onClick={close}>
              {result || localResult ? '关闭' : '取消'}
            </button>
            {activeMode === 'jenkins' && !result && job && (
              <button
                className="btn btn-primary"
                onClick={() => void submitJenkins()}
                disabled={starting || loading || !job.buildable}
              >
                <Play size={15} /> {starting ? '正在提交…' : '执行 Jenkins 编译'}
              </button>
            )}
            {activeMode === 'jenkins' && !result && !job && !loading && error && (
              <button
                className="btn btn-primary"
                onClick={() => setReloadToken((current) => current + 1)}
              >
                重新读取
              </button>
            )}
            {activeMode === 'local' && (!localResult || !localResult.ok) && (
              <button
                className="btn btn-primary"
                onClick={() => void submitLocalBuild()}
                disabled={!configuredForLocalBuild || localRunning}
              >
                {localRunning ? (
                  <LoaderCircle size={15} className="spin" />
                ) : (
                  <Play size={15} />
                )}
                {localRunning
                  ? '正在编译并上传…'
                  : localResult
                    ? '重新执行本地编译并上传'
                    : '执行本地编译并上传'}
              </button>
            )}
          </div>
        </>
      }
    >
      {repository && (
        <div className="build-mode-grid">
          <button
            className={`build-mode-card ${activeMode === 'jenkins' ? 'active' : ''}`}
            onClick={() => setMode('jenkins')}
            disabled={!account}
            title={account ? undefined : '请先在账号中心绑定 Jenkins 编译账号'}
          >
            <span className="build-mode-icon jenkins">
              <Cloud size={20} />
            </span>
            <span>
              <strong>Jenkins 远程编译</strong>
              <small>
                {account ? `${account.label} · ${account.serviceUrl}` : '未配置 Jenkins 编译账号'}
              </small>
            </span>
            <span className="build-mode-check">
              {activeMode === 'jenkins' ? <CheckCircle2 size={17} /> : null}
            </span>
          </button>
          <button
            className={`build-mode-card ${activeMode === 'local' ? 'active' : ''}`}
            onClick={() => setMode('local')}
          >
            <span className="build-mode-icon local">
              <Terminal size={20} />
            </span>
            <span>
              <strong>本地编译 + 设备上传</strong>
              <small>
                {configuredForLocalBuild
                  ? `项目脚本 · ${repository.deviceType} · ${repository.deviceUploadMethod.toUpperCase()} · ${repository.deviceAddress}`
                  : '尚未配置远端设备地址'}
              </small>
            </span>
            <span className="build-mode-check">
              {activeMode === 'local' ? <CheckCircle2 size={17} /> : null}
            </span>
          </button>
        </div>
      )}

      {activeMode === 'local' ? (
        <div className="local-build-panel">
          {!configuredForLocalBuild ? (
            <div className="build-state build-state-error">
              <TriangleAlert size={21} />
              <strong>本地编译尚未配置完整</strong>
              <p>请配置客户端代码路径、远端设备地址和设备账号；编译与上传命令会自动读取项目 package.json。</p>
              {onConfigureRepository && (
                <button className="btn btn-secondary" onClick={onConfigureRepository}>
                  前往仓库配置 <ArrowRight size={15} />
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="local-build-summary">
                <div>
                  <small>工作目录</small>
                  <code>{effectiveLocalPath}</code>
                </div>
                <div>
                  <small>编译命令</small>
                  <code>{repository?.localBuildCommand || '自动读取 web/package.json 或 lua/tools/package.json'}</code>
                </div>
                <div>
                  <small>设备类型</small>
                  <code>{repository?.deviceType}</code>
                </div>
                <div>
                  <small>设备账号</small>
                  <code>
                    {accounts.find((entry) => entry.id === repository?.deviceAccountId)?.label ||
                      repository?.deviceAccountId ||
                      '未选择'}
                  </code>
                </div>
                <div>
                  <small>上传目标</small>
                  <code>
                    {repository?.deviceUploadMethod.toUpperCase()} · {repository?.deviceAddress}
                  </code>
                </div>
                <div>
                  <small>上传指令</small>
                  <code>{repository?.deviceUploadCommand || '自动调用项目 yarn myac / myap / mysw 并追加设备参数'}</code>
                </div>
              </div>

              {localRunning && (
                <div className="build-state local-build-running">
                  <LoaderCircle size={22} className="spin" />
                  <strong>正在执行本地编译并上传设备</strong>
                  <p>执行客户端会运行项目原生编译脚本，成功后再执行项目原生设备上传脚本。</p>
                </div>
              )}

              {localResult && (
                <div className="local-build-results">
                  <div className="local-build-result-head">
                    <span className={localResult.ok ? 'ok' : 'failed'}>
                      {localResult.ok ? <CheckCircle2 size={19} /> : <TriangleAlert size={19} />}
                    </span>
                    <div>
                      <strong>
                        {localResult.ok ? '编译与上传已完成' : '编译或上传失败'}
                      </strong>
                      <small>{localResult.error ?? localResult.completedAt}</small>
                    </div>
                  </div>
                  <div className="local-build-step-card">
                    <div>
                      <strong>1. 本地编译</strong>
                      <span>
                        退出码 {localResult.build.exitCode} ·{' '}
                        {durationLabel(localResult.build.durationMs)}
                      </span>
                    </div>
                    <code>{localResult.build.command}</code>
                    {localResult.build.stdout && <pre>{localResult.build.stdout}</pre>}
                    {localResult.build.stderr && (
                      <pre className="stderr">{localResult.build.stderr}</pre>
                    )}
                  </div>
                  {localResult.upload && (
                    <div className="local-build-step-card">
                      <div>
                        <strong>2. 设备上传</strong>
                        <span>
                          {localResult.deviceType} · {localResult.uploadMethod.toUpperCase()} ·{' '}
                          {localResult.deviceAddress} · 退出码 {localResult.upload.exitCode} ·{' '}
                          {durationLabel(localResult.upload.durationMs)}
                        </span>
                      </div>
                      <code>{localResult.upload.command}</code>
                      {localResult.upload.stdout && <pre>{localResult.upload.stdout}</pre>}
                      {localResult.upload.stderr && (
                        <pre className="stderr">{localResult.upload.stderr}</pre>
                      )}
                    </div>
                  )}
                </div>
              )}
              {localError && !localResult && <div className="form-error">{localError}</div>}
            </>
          )}
        </div>
      ) : loading ? (
        <div className="build-state">
          <Hammer size={21} />
          <strong>正在读取 Jenkins 任务</strong>
          <p>将自动加载任务地址与参数默认值。</p>
        </div>
      ) : result ? (
        <>
          <div className="build-result-card">
            <span className="build-result-icon">
              <CheckCircle2 size={22} />
            </span>
            <div>
              <strong>{result.jobName} 已进入构建队列</strong>
              <p>{result.triggeredAt}</p>
            </div>
          </div>
          <div className="build-job-summary">
            <span className="build-job-icon">
              <Hammer size={18} />
            </span>
            <div>
              <strong>{result.jobName}</strong>
              <small title={result.jobUrl}>{result.jobUrl}</small>
            </div>
            <span className="build-parameter-count">
              已提交 {result.parameters.length} 个参数
            </span>
          </div>
          <div className="build-result-links">
            {queueOrHistoryUrl && (
              <a
                className="btn btn-secondary"
                href={queueOrHistoryUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink size={14} /> {latestBuildUrl ? '查看最新构建' : '查看构建队列'}
              </a>
            )}
            <a
              className="btn btn-secondary"
              href={jobDisplayUrl || result.jobUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              <ExternalLink size={14} /> 打开 Jenkins 任务
            </a>
          </div>
        </>
      ) : !job ? (
        <div className="build-state build-state-error">
          <TriangleAlert size={21} />
          <strong>无法读取编译任务</strong>
          <p>{error || '请检查编译账号服务地址和凭据配置。'}</p>
        </div>
      ) : (
        <>
          <div className="build-job-summary">
            <span className="build-job-icon">
              <Hammer size={18} />
            </span>
            <div>
              <strong>{job.name}</strong>
              <small title={jobDisplayUrl || job.jobUrl}>{jobDisplayUrl || job.jobUrl}</small>
            </div>
            <span className="build-parameter-count">{job.parameters.length} 个参数</span>
          </div>
          {job.parameters.length === 0 ? (
            <div className="form-note">
              <Play size={14} /> <strong>该任务无需参数</strong>，可直接执行编译。
            </div>
          ) : (
            job.parameters.map((parameter) => (
              <Field
                key={parameter.name}
                label={parameter.name}
                hint={parameter.description}
              >
                {parameter.choices?.length ? (
                  <select
                    value={values[parameter.name] ?? parameter.defaultValue}
                    onChange={(event) =>
                      setValues((current) => ({
                        ...current,
                        [parameter.name]: event.target.value,
                      }))
                    }
                  >
                    {parameter.choices.map((choice) => (
                      <option key={choice} value={choice}>
                        {choice}
                      </option>
                    ))}
                  </select>
                ) : parameter.type === 'BooleanParameterDefinition' ? (
                  <select
                    value={values[parameter.name] ?? parameter.defaultValue}
                    onChange={(event) =>
                      setValues((current) => ({
                        ...current,
                        [parameter.name]: event.target.value,
                      }))
                    }
                  >
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : parameter.type === 'TextParameterDefinition' ? (
                  <textarea
                    rows={3}
                    value={values[parameter.name] ?? parameter.defaultValue}
                    onChange={(event) =>
                      setValues((current) => ({
                        ...current,
                        [parameter.name]: event.target.value,
                      }))
                    }
                  />
                ) : (
                  <input
                    type={parameter.type.toLowerCase().includes('password') ? 'password' : 'text'}
                    value={values[parameter.name] ?? parameter.defaultValue}
                    onChange={(event) =>
                      setValues((current) => ({
                        ...current,
                        [parameter.name]: event.target.value,
                      }))
                    }
                  />
                )}
              </Field>
            ))
          )}
          {error && <div className="form-error">{error}</div>}
          {!job.buildable && (
            <div className="form-error">该 Jenkins 任务当前不可构建，请检查任务状态或权限。</div>
          )}
        </>
      )}
    </Modal>
  )
}
