import type {
  Account,
  BuildJobInfo,
  BuildTriggerResult,
  DefectResolution,
  FeishuAgentCommand,
  FeishuInboxItem,
  FeishuAgentPairingSummary,
  FeishuIntegrationStatus,
  FeishuSyncResult,
  FeishuSyncTokenBootstrapResult,
  FeishuSyncTokenStatus,
  PipelineRun,
  PlatformKey,
  ProjectBuild,
  LocalProjectBuildStart,
  DeviceType,
  DeviceUploadMethod,
  Priority,
  Repository,
  RuijieConnectionResult,
  RuijieSyncInput,
  RuijieSyncResult,
  TestReport,
  WorkItem,
  WorkItemType,
} from './types'

const API_BASE = import.meta.env.VITE_API_BASE ?? '/api'

export interface BootstrapData {
  repositories: Repository[]
  accounts: Account[]
  workItems: WorkItem[]
  pipelines: PipelineRun[]
  reports: TestReport[]
  feishuInbox: FeishuInboxItem[]
  feishuIntegration: FeishuIntegrationStatus
}

export interface FeishuConnectInput {
  accessToken?: string
  pluginId?: string
  pluginSecret?: string
  userKey?: string
  projectKey: string
  defaultRepoId: string
  requirementTypeKey: string
  defectTypeKey: string
  defaultOwner?: string
  closeTransitionId?: string
  webhookSecret?: string
}

export interface RepositoryInput {
  name: string
  url: string
  branch: string
  localPath?: string
  buildEnabled?: boolean
  buildAccountId?: string
  localBuildCommand?: string
  deviceAccountId?: string
  deviceType?: DeviceType
  deviceUploadMethod?: DeviceUploadMethod
  deviceAddress?: string
  deviceUploadCommand?: string
  language: string
  accountId: string
}

export interface RepositorySettingsInput {
  branch?: string
  localPath?: string
  buildEnabled?: boolean
  buildAccountId?: string
  localBuildCommand?: string
  deviceAccountId?: string
  deviceType?: DeviceType
  deviceUploadMethod?: DeviceUploadMethod
  deviceAddress?: string
  deviceUploadCommand?: string
}

export interface AccountInput {
  platform: PlatformKey
  username: string
  password: string
  label: string
  serviceUrl?: string
}

export interface AccountUpdateInput {
  platform?: PlatformKey
  username?: string
  password?: string
  label?: string
  serviceUrl?: string
}

export interface WorkItemInput {
  type: WorkItemType
  title: string
  description: string
  priority: Priority
  repoId: string
  branch: string
  owner: string
  source?: 'local' | 'feishu' | 'ruijie'
  externalId?: string
  designReference?: string
  requirementBreakdown?: string
}

export interface WorkItemDeliveryContextInput {
  requirementBreakdown?: string
  designReference?: string
  defectNote?: string
  defectResolution?: DefectResolution
}

export interface WorkItemDeliveryContext {
  workItem: WorkItem
  requirementBreakdown?: string
  designReference?: string
  defectNote?: string
  defectResolution?: DefectResolution
  feishuWriteback?: 'direct' | 'cli'
}

export interface ImportResult<T> {
  items: T[]
  count: number
  skipped: number
}

export interface AuthSessionData {
  authenticated: boolean
  user?: import('./types').AuthUser
  expiresAt?: string
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    credentials: 'same-origin',
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...init?.headers,
    },
  })

  if (!response.ok) {
    if (response.status === 401 && !path.startsWith('/auth/')) {
      window.dispatchEvent(new Event('orbit:unauthorized'))
    }
    const payload = (await response.json().catch(() => null)) as
      | { error?: { code?: string; message?: string } }
      | null
    throw new ApiError(
      response.status,
      payload?.error?.code ?? 'REQUEST_FAILED',
      payload?.error?.message ?? `请求失败（HTTP ${response.status}）`,
    )
  }

  return (await response.json()) as T
}

export const api = {
  getSession: () => request<AuthSessionData>('/auth/session'),
  login: (input: { username: string; password: string }) =>
    request<AuthSessionData>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  register: (input: { username: string; password: string }) =>
    request<AuthSessionData>('/auth/register', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  logout: () => request<{ ok: true }>('/auth/logout', { method: 'POST' }),
  bootstrap: () =>
    request<BootstrapData>('/bootstrap?includeWorkItems=0&includeFeishuInbox=0'),
  listWorkItems: () => request<WorkItem[]>('/work-items'),
  listFeishuInbox: () => request<FeishuInboxItem[]>('/feishu/inbox'),
  createRepository: (input: RepositoryInput) =>
    request<Repository>('/repositories', { method: 'POST', body: JSON.stringify(input) }),
  updateRepositorySettings: (id: string, input: RepositorySettingsInput) =>
    request<Repository>(`/repositories/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  createAccount: (input: AccountInput) =>
    request<Account>('/accounts', { method: 'POST', body: JSON.stringify(input) }),
  updateAccount: (id: string, input: AccountUpdateInput) =>
    request<Account>(`/accounts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  deleteAccount: (id: string) =>
    request<{ ok: true }>(`/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getBuildJob: (id: string, clientId?: string) =>
    request<BuildJobInfo>(
      `/accounts/${encodeURIComponent(id)}/build-job${
        clientId ? `?clientId=${encodeURIComponent(clientId)}` : ''
      }`,
    ),
  triggerBuild: (
    id: string,
    parameters: Record<string, string>,
    clientId?: string,
    repoId?: string,
  ) =>
    request<BuildTriggerResult>(`/accounts/${encodeURIComponent(id)}/build`, {
      method: 'POST',
      body: JSON.stringify({
        parameters,
        ...(clientId ? { clientId } : {}),
        ...(repoId ? { repoId } : {}),
      }),
    }),
  startLocalProjectBuild: (id: string, clientId?: string) =>
    request<LocalProjectBuildStart>(`/repositories/${encodeURIComponent(id)}/local-build`, {
      method: 'POST',
      body: JSON.stringify({ ...(clientId ? { clientId } : {}) }),
    }),
  listProjectBuilds: (repoId: string, limit = 10) =>
    request<ProjectBuild[]>(
      `/repositories/${encodeURIComponent(repoId)}/builds?limit=${encodeURIComponent(String(limit))}`,
    ),
  getProjectBuild: (id: string) =>
    request<ProjectBuild>(`/project-builds/${encodeURIComponent(id)}`),
  getAgentCommand: (id: string) =>
    request<FeishuAgentCommand>(
      `/integrations/feishu/agent/commands/${encodeURIComponent(id)}`,
    ),
  importAccounts: (accounts: AccountInput[]) =>
    request<ImportResult<Account>>('/accounts/import', {
      method: 'POST',
      body: JSON.stringify({ accounts }),
    }),
  createWorkItem: (input: WorkItemInput) =>
    request<WorkItem>('/work-items', { method: 'POST', body: JSON.stringify(input) }),
  getWorkItem: (id: string) =>
    request<WorkItem>(`/work-items/${encodeURIComponent(id)}`),
  getWorkItemDeliveryContext: (id: string) =>
    request<WorkItemDeliveryContext>(
      `/work-items/${encodeURIComponent(id)}/delivery-context`,
    ),
  saveWorkItemDeliveryContext: (id: string, input: WorkItemDeliveryContextInput) =>
    request<WorkItemDeliveryContext>(
      `/work-items/${encodeURIComponent(id)}/delivery-context`,
      { method: 'PUT', body: JSON.stringify(input) },
    ),
  importWorkItems: (items: WorkItemInput[]) =>
    request<ImportResult<WorkItem>>('/work-items/import', {
      method: 'POST',
      body: JSON.stringify({ items }),
    }),
  connectFeishu: (input: FeishuConnectInput) =>
    request<FeishuIntegrationStatus>('/integrations/feishu/connect', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  testFeishu: () =>
    request<{ ok: true; projectName?: string }>('/integrations/feishu/test', {
      method: 'POST',
    }),
  syncFeishu: () =>
    request<FeishuSyncResult>('/integrations/feishu/sync', {
      method: 'POST',
    }),
  testRuijie: (accountId: string) =>
    request<RuijieConnectionResult>('/integrations/ruijie/test', {
      method: 'POST',
      body: JSON.stringify({ accountId }),
    }),
  syncRuijie: (input: RuijieSyncInput) =>
    request<RuijieSyncResult>('/integrations/ruijie/sync', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getFeishuSyncTokenStatus: () =>
    request<FeishuSyncTokenStatus>('/integrations/feishu/sync-token'),
  getFeishuAgentPairings: () =>
    request<FeishuAgentPairingSummary[]>('/integrations/feishu/agent/pairings'),
  approveFeishuAgentPairing: (clientId: string, repoPaths: Record<string, string>) =>
    request<FeishuAgentPairingSummary>(
      `/integrations/feishu/agent/pairings/${encodeURIComponent(clientId)}/approve`,
      { method: 'POST', body: JSON.stringify({ repoPaths }) },
    ),
  bootstrapFeishuSyncToken: () =>
    request<FeishuSyncTokenBootstrapResult>('/integrations/feishu/sync-token/bootstrap', {
      method: 'POST',
    }),
  disconnectFeishu: () =>
    request<FeishuIntegrationStatus>('/integrations/feishu/disconnect', {
      method: 'POST',
    }),
}
