import {
  ArrowRight,
  Box,
  CheckCircle2,
  Clock3,
  Copy,
  Eye,
  FolderGit2,
  GitBranch,
  GitFork,
  Hammer,
  Link2,
  Pencil,
  Plus,
  Search,
  Settings2,
  Sparkles,
  TriangleAlert,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../api'
import { BuildDialog } from '../components/BuildDialog'
import { ProjectBuildDialog } from '../components/ProjectBuildDialog'
import { Field, Modal, StatusBadge } from '../components/ui'
import { useDeliveryUi } from '../deliveryUi'
import { useData } from '../store'
import type {
  Account,
  DeviceType,
  DeviceUploadMethod,
  PageKey,
  ProjectBuild,
  Repository,
} from '../types'

const repoColors = ['#5b5ce2', '#0f9f87', '#2575d9', '#e07a2f']

export function Repositories({
  onNavigate,
}: {
  onNavigate: (page: PageKey, runId?: string) => void
}) {
  const {
    repositories,
    accounts,
    workItems,
    pipelines,
    addRepository,
    updateRepositorySettings,
    notify,
  } = useData()
  const { openDeliveryDialog } = useDeliveryUi()
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<'all' | 'healthy' | 'warning'>('all')
  const [modalOpen, setModalOpen] = useState(false)
  const [url, setUrl] = useState('')
  const [name, setName] = useState('')
  const [branch, setBranch] = useState('develop')
  const [localPath, setLocalPath] = useState('')
  const [buildEnabled, setBuildEnabled] = useState(true)
  const [buildAccountId, setBuildAccountId] = useState('')
  const [language, setLanguage] = useState('Vue 3 + Lua')
  const [accountId, setAccountId] = useState(
    accounts.find((account) => account.platform === 'git')?.id ?? '',
  )
  const [branchRepo, setBranchRepo] = useState<Repository | null>(null)
  const [branchDraft, setBranchDraft] = useState('')
  const [localPathDraft, setLocalPathDraft] = useState('')
  const [buildEnabledDraft, setBuildEnabledDraft] = useState(true)
  const [buildAccountDraft, setBuildAccountDraft] = useState('')
  const [localBuildCommandDraft, setLocalBuildCommandDraft] = useState('')
  const [deviceAccountDraft, setDeviceAccountDraft] = useState('')
  const [deviceTypeDraft, setDeviceTypeDraft] = useState<DeviceType>('AC')
  const [deviceUploadMethodDraft, setDeviceUploadMethodDraft] =
    useState<DeviceUploadMethod>('https')
  const [deviceAddressDraft, setDeviceAddressDraft] = useState('')
  const [deviceUploadCommandDraft, setDeviceUploadCommandDraft] = useState('')
  const [branchSaving, setBranchSaving] = useState(false)
  const [buildTarget, setBuildTarget] = useState<{
    repo: Repository
    account: Account | null
  } | null>(null)
  const [buildsByRepo, setBuildsByRepo] = useState<Record<string, ProjectBuild[]>>({})
  const [statusBuild, setStatusBuild] = useState<ProjectBuild | null>(null)

  useEffect(() => {
    let cancelled = false
    if (repositories.length === 0) {
      setBuildsByRepo({})
      return
    }
    void Promise.all(
      repositories.map(async (repo) => [
        repo.id,
        await api.listProjectBuilds(repo.id, 10).catch(() => []),
      ] as const),
    )
      .then((entries) => {
        if (cancelled) return
        setBuildsByRepo(Object.fromEntries(entries))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [repositories])

  const mergeBuild = (build: ProjectBuild) => {
    setBuildsByRepo((current) => {
      const builds = current[build.repoId] ?? []
      return {
        ...current,
        [build.repoId]: [build, ...builds.filter((entry) => entry.id !== build.id)].slice(0, 10),
      }
    })
    setStatusBuild((current) => (current?.id === build.id ? build : current))
  }

  const gitAccounts = accounts.filter((account) => account.platform === 'git')
  const buildAccounts = accounts.filter(
    (account) => account.platform === 'build' && Boolean(account.serviceUrl),
  )
  const deviceAccounts = accounts.filter((account) => account.platform === 'device')
  const filtered = useMemo(
    () =>
      repositories.filter((repo) => {
        const matchesSearch = [repo.name, repo.url, repo.branch, repo.localPath, repo.language]
          .join(' ')
          .toLowerCase()
          .includes(search.toLowerCase())
        const matchesFilter = filter === 'all' || repo.status === filter
        return matchesSearch && matchesFilter
      }),
    [filter, repositories, search],
  )

  const openDelivery = (repo: Repository) => {
    const item = workItems.find(
      (entry) => entry.repoId === repo.id && entry.status !== '已关闭',
    )
    openDeliveryDialog(item?.id)
  }

  const openProjectBuild = (repo: Repository) => {
    const account =
      buildAccounts.find((entry) => entry.id === repo.buildAccountId) ??
      buildAccounts[0] ??
      null
    const localConfigured = Boolean(repo.deviceAddress && repo.deviceAccountId)
    if (!account && !localConfigured) {
      notify(
        '未配置编译方式',
        '请先绑定 Jenkins 编译账号，或在仓库配置中填写远端设备地址并选择设备账号。',
        'warning',
      )
      return
    }
    setBuildTarget({ repo, account })
  }

  const inferName = (value: string) => {
    const withoutGit = value.replace(/\.git$/, '').replace(/\/$/, '')
    const inferred = withoutGit.split(/[/:]/).pop() ?? ''
    if (!name && inferred) setName(inferred)
  }

  const submitRepo = async () => {
    if (!url.trim() || !name.trim() || !branch.trim() || !accountId) return
    try {
      await addRepository({
        name: name.trim(),
        url: url.trim(),
        branch: branch.trim(),
        localPath: localPath.trim(),
        buildEnabled,
        buildAccountId,
        language,
        accountId,
      })
      setModalOpen(false)
      setUrl('')
      setName('')
      setBranch('develop')
      setLocalPath('')
      setBuildEnabled(true)
      setBuildAccountId('')
    } catch {
      // The data provider already reports the API error as a toast.
    }
  }

  const copyRepositoryUrl = async (repo: Repository) => {
    try {
      await navigator.clipboard.writeText(repo.url)
      notify('仓库地址已复制', `${repo.name} · ${repo.url}`, 'info')
    } catch {
      notify('复制失败', '浏览器未授予剪贴板权限，请手动选择地址', 'warning')
    }
  }

  const openSettingsModal = (repo: Repository) => {
    setBranchRepo(repo)
    setBranchDraft(repo.branch)
    setLocalPathDraft(repo.localPath)
    setBuildEnabledDraft(repo.buildEnabled)
    setBuildAccountDraft(repo.buildAccountId)
    setLocalBuildCommandDraft(repo.localBuildCommand)
    setDeviceAccountDraft(repo.deviceAccountId)
    setDeviceTypeDraft(repo.deviceType)
    setDeviceUploadMethodDraft(repo.deviceUploadMethod)
    setDeviceAddressDraft(repo.deviceAddress)
    setDeviceUploadCommandDraft(repo.deviceUploadCommand)
  }

  const submitSettings = async () => {
    if (!branchRepo || !branchDraft.trim()) return
    setBranchSaving(true)
    try {
      await updateRepositorySettings(branchRepo.id, {
        branch: branchDraft.trim(),
        localPath: localPathDraft.trim(),
        buildEnabled: buildEnabledDraft,
        buildAccountId: buildAccountDraft,
        localBuildCommand: localBuildCommandDraft,
        deviceAccountId: deviceAccountDraft,
        deviceType: deviceTypeDraft,
        deviceUploadMethod: deviceUploadMethodDraft,
        deviceAddress: deviceAddressDraft,
        deviceUploadCommand: deviceUploadCommandDraft,
      })
      setBranchRepo(null)
    } catch {
      // The data provider already reports the API error as a toast.
    } finally {
      setBranchSaving(false)
    }
  }

  const healthyCount = repositories.filter((repo) => repo.status === 'healthy').length
  const branchCount = new Set(repositories.map((repo) => repo.branch)).size
  const latestSync = repositories[0]?.lastSync

  return (
    <div className="page-enter">
      <div className="page-header">
        <div>
          <span className="eyebrow">
            <GitFork size={13} /> CODE SOURCES
          </span>
          <h1>代码仓库</h1>
          <p>接入需要管理与修订的 Git 仓库，指定默认分支并关联平台凭据。</p>
        </div>
        <div className="page-header-actions">
          <button className="btn btn-secondary" onClick={() => onNavigate('accounts')}>
            <Link2 size={16} /> 账号中心
          </button>
          <button className="btn btn-primary" onClick={() => setModalOpen(true)}>
            <Plus size={16} /> 接入 Git 仓库
          </button>
        </div>
      </div>

      <div className="repo-summary-strip">
        <div>
          <span className="summary-icon indigo">
            <GitFork size={18} />
          </span>
          <span>
            <small>已接入仓库</small>
            <strong>{repositories.length}</strong>
          </span>
        </div>
        <div>
          <span className="summary-icon green">
            <CheckCircle2 size={18} />
          </span>
          <span>
            <small>仓库健康</small>
            <strong>{healthyCount} / {repositories.length}</strong>
          </span>
        </div>
        <div>
          <span className="summary-icon blue">
            <GitBranch size={18} />
          </span>
          <span>
            <small>默认分支</small>
            <strong>{branchCount}</strong>
          </span>
        </div>
        <div>
          <span className="summary-icon orange">
            <Clock3 size={18} />
          </span>
          <span>
            <small>最近同步</small>
            <strong>{latestSync ?? '暂无同步'}</strong>
          </span>
        </div>
      </div>

      <div className="list-toolbar">
        <div className="filter-chips">
          <button className={filter === 'all' ? 'active' : ''} onClick={() => setFilter('all')}>
            全部仓库 <span>{repositories.length}</span>
          </button>
          <button
            className={filter === 'healthy' ? 'active' : ''}
            onClick={() => setFilter('healthy')}
          >
            健康 <span>{healthyCount}</span>
          </button>
          <button
            className={filter === 'warning' ? 'active' : ''}
            onClick={() => setFilter('warning')}
          >
            需关注 <span>{repositories.length - healthyCount}</span>
          </button>
        </div>
        <label className="toolbar-search">
          <Search size={16} />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="搜索仓库、分支或语言"
          />
        </label>
      </div>

      <div className="repo-grid">
        {filtered.map((repo, index) => {
          const account = accounts.find((entry) => entry.id === repo.accountId)
          const buildAccount = accounts.find((entry) => entry.id === repo.buildAccountId)
          const projectBuildAccount =
            buildAccounts.find((entry) => entry.id === repo.buildAccountId) ?? buildAccounts[0]
          const projectBuildAvailable = Boolean(
            projectBuildAccount ||
              Boolean(repo.deviceAddress && repo.deviceAccountId),
          )
          const repoRuns = pipelines.filter((run) => run.repoId === repo.id)
          const latestRun = repoRuns[0]
          const latestBuild = buildsByRepo[repo.id]?.[0]
          return (
            <article className="repo-card card" key={repo.id}>
              <div className="repo-card-head">
                <span
                  className="repo-logo repo-logo-large"
                  style={{ background: repoColors[index % repoColors.length] }}
                >
                  {repo.name.slice(0, 1).toUpperCase()}
                </span>
                <div className="repo-card-title">
                  <h2>{repo.name}</h2>
                  <button
                    className="repo-url repo-url-copy"
                    onClick={() => copyRepositoryUrl(repo)}
                    title="复制仓库地址，不打开外部页面"
                  >
                    {repo.url}
                    <Copy size={11} />
                  </button>
                </div>
                <span className={`repo-health repo-health-${repo.status}`}>
                  <span />
                  {repo.status === 'healthy' ? '健康' : '需关注'}
                </span>
              </div>

              <div className="repo-branch-pill">
                <GitBranch size={15} />
                <span>{repo.branch}</span>
                <button
                  className="repo-branch-edit"
                  onClick={() => openSettingsModal(repo)}
                  title="修改分支与本地路径"
                >
                  <Pencil size={11} /> 修改
                </button>
                <small>默认分支</small>
              </div>

              <div className={`repo-local-path ${repo.localPath ? '' : 'repo-local-path-empty'}`}>
                <FolderGit2 size={14} />
                <span title={repo.localPath || undefined}>
                  {repo.localPath || '未配置客户端代码路径，无法执行本机交付'}
                </span>
              </div>

              <div className="repo-meta-grid">
                <div>
                  <small>代码语言</small>
                  <strong>{repo.language}</strong>
                </div>
                <div>
                  <small>认证账号</small>
                  <strong>{account?.username ?? '未绑定'}</strong>
                </div>
                <div>
                  <small>推送后编译</small>
                  <strong>
                    {repo.buildEnabled
                      ? `启用 · ${
                          buildAccount?.label ??
                          (buildAccounts.length > 0 ? '默认编译账号' : '未配置编译账号')
                        }`
                      : '未启用'}
                  </strong>
                </div>
                <div>
                  <small>最新版本</small>
                  <strong>{repo.latestVersion}</strong>
                </div>
              </div>

              <div className="repo-latest-run">
                <span className="repo-run-icon">
                  {latestRun ? <Box size={16} /> : <Sparkles size={16} />}
                </span>
                <div>
                  <small>最近一次交付</small>
                  {latestRun ? (
                    <span>
                      <strong>{latestRun.id}</strong>
                      <StatusBadge status={latestRun.status} />
                    </span>
                  ) : (
                    <strong>尚未执行</strong>
                  )}
                </div>
                {latestRun && (
                  <button
                    className="icon-btn"
                    onClick={() => onNavigate('pipelines', latestRun.id)}
                    aria-label="查看流水线"
                  >
                    <ArrowRight size={16} />
                  </button>
                )}
              </div>

              <div className={`repo-build-latest ${latestBuild ? `repo-build-latest-${latestBuild.status}` : ''}`}>
                <span className="repo-run-icon">
                  <Hammer size={16} />
                </span>
                <div>
                  <small>最近一次编译</small>
                  {latestBuild ? (
                    <span className="repo-build-latest-copy">
                      <strong>{latestBuild.mode === 'jenkins' ? 'Jenkins' : '本地编译'}</strong>
                      <StatusBadge status={latestBuild.status} />
                      <em>{latestBuild.stage}</em>
                    </span>
                  ) : (
                    <strong>暂无编译记录</strong>
                  )}
                </div>
                {latestBuild && (
                  <button
                    className="btn btn-quiet repo-build-status-button"
                    onClick={() => setStatusBuild(latestBuild)}
                  >
                    <Eye size={14} /> 查看状态
                  </button>
                )}
              </div>

              <div className="repo-card-footer">
                <div className="repo-card-footer-actions">
                  <button className="btn btn-quiet" onClick={() => openSettingsModal(repo)}>
                    <Settings2 size={15} /> 配置
                  </button>
                  <button
                    className="btn btn-quiet repo-build-button"
                    onClick={() => openProjectBuild(repo)}
                    disabled={!projectBuildAvailable}
                    title={
                      projectBuildAvailable
                        ? '选择 Jenkins 远程编译或本地编译并上传设备'
                        : '请先配置 Jenkins 编译账号或远端设备地址及设备账号'
                    }
                  >
                    <Hammer size={15} /> 启动编译
                  </button>
                </div>
                <button className="btn btn-soft-primary" onClick={() => openDelivery(repo)}>
                  发起交付 <ArrowRight size={15} />
                </button>
              </div>
              {repo.status === 'warning' && (
                <div className="repo-warning">
                  <TriangleAlert size={13} /> 最近同步失败，请检查分支权限或凭据状态
                </div>
              )}
            </article>
          )
        })}
      </div>

      {filtered.length === 0 && (
        <div className="card empty-state">
          <h3>没有匹配的仓库</h3>
          <p>尝试调整搜索词或筛选条件。</p>
        </div>
      )}

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="接入 Git 仓库"
        subtitle="配置仓库地址、目标分支、客户端代码路径、认证账号与编译系统"
        footer={
          <>
            <span className="modal-footer-hint">
              <CheckCircle2 size={15} /> 仓库信息将持久化到本地数据库
            </span>
            <div className="modal-footer-actions">
              <button className="btn btn-secondary" onClick={() => setModalOpen(false)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                onClick={submitRepo}
                disabled={!url || !name || !branch || !accountId}
              >
                连接并校验
              </button>
            </div>
          </>
        }
      >
        <Field label="Git 仓库地址" required hint="支持 SSH 与 HTTPS">
          <div className="input-with-icon">
            <GitFork size={15} />
            <input
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              onBlur={() => inferName(url)}
              placeholder="http://cloudgit.rj.link/sme/sme-main.git"
              autoFocus
            />
          </div>
        </Field>
        <div className="field-row">
          <Field label="仓库名称" required>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="project-name"
            />
          </Field>
          <Field label="默认管理分支" required>
            <div className="input-with-icon">
              <GitBranch size={15} />
              <input
                value={branch}
                onChange={(event) => setBranch(event.target.value)}
                placeholder="develop 或 release/v12.0"
              />
            </div>
          </Field>
        </div>
        <Field
          label="客户端代码路径"
          hint="填写当前客户端上的绝对目录（如 /Users/name/sme/sme-main）。保存时不在服务器校验；真实提交要求服务端能访问该路径。"
        >
          <div className="input-with-icon">
            <FolderGit2 size={15} />
            <input
              value={localPath}
              onChange={(event) => setLocalPath(event.target.value)}
              placeholder="/Users/name/sme/sme-main"
            />
          </div>
        </Field>
        <label className="check-row">
          <input
            type="checkbox"
            checked={buildEnabled}
            onChange={(event) => setBuildEnabled(event.target.checked)}
          />
          <span className="custom-check" />
          <span>
            <strong>推送后执行系统编译</strong>
            <small>关闭后本仓库的交付不会触发 Jenkins 或其他编译系统</small>
          </span>
        </label>
        <Field
          label="编译系统账号"
          hint="不同项目可绑定不同的 Jenkins 任务；未指定时使用带服务地址的默认编译账号"
        >
          <select
            value={buildAccountId}
            onChange={(event) => setBuildAccountId(event.target.value)}
            disabled={!buildEnabled || buildAccounts.length === 0}
          >
            <option value="">未指定（使用默认编译账号）</option>
            {buildAccounts.map((buildAccount) => (
              <option key={buildAccount.id} value={buildAccount.id}>
                {buildAccount.label} · {buildAccount.serviceUrl}
              </option>
            ))}
          </select>
        </Field>
        <div className="field-row">
          <Field label="主要语言">
            <select value={language} onChange={(event) => setLanguage(event.target.value)}>
              <option>Vue 3 + Lua</option>
              <option>Vue 3</option>
              <option>Lua</option>
              <option>TypeScript</option>
              <option>React</option>
              <option>C++</option>
              <option>Python</option>
              <option>Rust</option>
              <option>Go</option>
              <option>Shell</option>
            </select>
          </Field>
          <Field label="认证账号" required>
            <select value={accountId} onChange={(event) => setAccountId(event.target.value)}>
              {gitAccounts.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.username} · {account.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <div className="form-note">
          <Link2 size={15} />
          <span>
            尚未绑定 Git 账号？前往 <button className="inline-link" onClick={() => onNavigate('accounts')}>账号中心</button> 添加
          </span>
        </div>
      </Modal>

      <BuildDialog
        account={buildTarget?.account ?? null}
        repository={buildTarget?.repo}
        titlePrefix="启动项目编译"
        onClose={() => setBuildTarget(null)}
        onBuildUpdated={mergeBuild}
        onConfigureRepository={() => {
          const repo = buildTarget?.repo
          setBuildTarget(null)
          if (repo) openSettingsModal(repo)
        }}
      />

      <ProjectBuildDialog
        build={statusBuild}
        repositoryName={repositories.find((repo) => repo.id === statusBuild?.repoId)?.name}
        onClose={() => setStatusBuild(null)}
        onUpdated={mergeBuild}
      />

      <Modal
        open={branchRepo !== null}
        onClose={() => setBranchRepo(null)}
        title="仓库配置"
        subtitle={branchRepo ? `${branchRepo.name} · ${branchRepo.url}` : undefined}
        footer={
          <>
            <span className="modal-footer-hint">
              <CheckCircle2 size={15} /> 修改分支会同步关联工作项；客户端路径与编译配置用于本机交付
            </span>
            <div className="modal-footer-actions">
              <button className="btn btn-secondary" onClick={() => setBranchRepo(null)}>
                取消
              </button>
              <button
                className="btn btn-primary"
                onClick={submitSettings}
                disabled={!branchDraft.trim() || branchSaving}
              >
                {branchSaving ? '正在保存…' : '保存配置'}
              </button>
            </div>
          </>
        }
      >
        <Field
          label="默认管理分支"
          required
          hint="支持 develop、release/v12.0 等分支名；修改后关联工作项的分支会同步更新"
        >
          <div className="input-with-icon">
            <GitBranch size={15} />
            <input
              value={branchDraft}
              onChange={(event) => setBranchDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void submitSettings()
              }}
              placeholder="develop 或 release/v12.0"
              autoFocus
            />
          </div>
        </Field>
        <Field
          label="客户端代码路径"
          hint="保存当前客户端的绝对目录；一键交付由本机代理读取该路径并执行 Codex。留空则无法发起真实本机交付。"
        >
          <div className="input-with-icon">
            <FolderGit2 size={15} />
            <input
              value={localPathDraft}
              onChange={(event) => setLocalPathDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void submitSettings()
              }}
              placeholder="/Users/name/sme/sme-main"
            />
          </div>
        </Field>
        <label className="check-row">
          <input
            type="checkbox"
            checked={buildEnabledDraft}
            onChange={(event) => setBuildEnabledDraft(event.target.checked)}
          />
          <span className="custom-check" />
          <span>
            <strong>推送后执行系统编译</strong>
            <small>这是本项目的默认选项，发起交付时仍可单独调整</small>
          </span>
        </label>
        <Field
          label="编译系统账号"
          hint="选择该项目对应的 Jenkins 任务账号；留空时使用默认编译账号"
        >
          <select
            value={buildAccountDraft}
            onChange={(event) => setBuildAccountDraft(event.target.value)}
            disabled={!buildEnabledDraft || buildAccounts.length === 0}
          >
            <option value="">未指定（使用默认编译账号）</option>
            {buildAccounts.map((buildAccount) => (
              <option key={buildAccount.id} value={buildAccount.id}>
                {buildAccount.label} · {buildAccount.serviceUrl}
              </option>
            ))}
          </select>
        </Field>

        <div className="repo-build-section">
          <div className="repo-build-section-head">
            <span>
              <Hammer size={16} />
              <strong>本地编译与设备上传</strong>
            </span>
            <small>由在线执行客户端直接运行项目 package.json 中的编译与上传脚本；命令可留空自动匹配</small>
          </div>
          <Field
            label="本地编译命令（可选）"
            hint="留空时自动读取 web/package.json 的 build 或 lua/tools/package.json 的 tar:ac / tar:ap / tar:switch"
          >
            <textarea
              rows={3}
              value={localBuildCommandDraft}
              onChange={(event) => setLocalBuildCommandDraft(event.target.value)}
              placeholder="npm run build"
            />
          </Field>
          <div className="field-row-3">
            <Field label="设备类型" hint="上传时通过 $DEVICE_TYPE 传给指令">
              <select
                value={deviceTypeDraft}
                onChange={(event) => setDeviceTypeDraft(event.target.value as DeviceType)}
              >
                <option value="AC">AC</option>
                <option value="AP">AP</option>
                <option value="SWITCH">SWITCH</option>
              </select>
            </Field>
            <Field label="设备上传方式">
              <select
                value={deviceUploadMethodDraft}
                onChange={(event) =>
                  setDeviceUploadMethodDraft(event.target.value as DeviceUploadMethod)
                }
              >
                <option value="https">HTTPS</option>
                <option value="ssh">SSH</option>
              </select>
            </Field>
            <Field
              label="设备地址"
              hint={
                deviceUploadMethodDraft === 'https'
                  ? '设备地址，例如 10.52.41.20:4443 或 https://host/path'
                  : 'SSH 目标，例如 admin@host:22'
              }
            >
              <input
                value={deviceAddressDraft}
                onChange={(event) => setDeviceAddressDraft(event.target.value)}
                placeholder={
                  deviceUploadMethodDraft === 'https'
                    ? '10.52.41.20:4443'
                    : 'admin@192.168.1.1'
                }
              />
            </Field>
          </div>
          <Field
            label="设备账号"
            hint={
              deviceAccounts.length > 0
                ? '账号和密码在账号中心加密保存；编译时仅下发给已授权的本机代理'
                : '请先在账号中心新增平台为“设备”的账号'
            }
          >
            <select
              value={deviceAccountDraft}
              onChange={(event) => setDeviceAccountDraft(event.target.value)}
            >
              <option value="">请选择设备账号</option>
              {deviceAccounts.map((deviceAccount) => (
                <option key={deviceAccount.id} value={deviceAccount.id}>
                  {deviceAccount.label} · {deviceAccount.username} · {deviceAccount.secretHint}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label="设备上传指令（可选）"
            hint="留空时直接调用 lua/tools/package.json 的 myac / myap / mysw 或 myacweb / myapweb / myswweb，并在命令末尾追加设备 IP、端口和所选账号参数"
          >
            <textarea
              rows={3}
              value={deviceUploadCommandDraft}
              onChange={(event) => setDeviceUploadCommandDraft(event.target.value)}
              placeholder='curl -f -F file=@dist/firmware.bin "$DEVICE_ADDRESS"'
            />
          </Field>
        </div>
      </Modal>

    </div>
  )
}
