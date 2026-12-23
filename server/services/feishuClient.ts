import { createHash } from 'node:crypto'
import type { DefectResolution, Priority, WorkItemType } from '../domain/types.js'
import { nowIso } from '../domain/time.js'
import { mergePersonDisplayText, personDisplayText } from './personDisplay.js'

const DEFAULT_PAGE_SIZE = 50
const MAX_PAGES = 200
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000
const NUMERIC_USER_KEY_PATTERN = /^\d{8,}$/

interface TokenCacheEntry {
  token: string
  expiresAt: number
}

const tokenCache = new Map<string, TokenCacheEntry>()

export type FeishuPersonNameResolver = (
  userKeys: readonly string[],
) => Promise<ReadonlyMap<string, string>>

export interface FeishuProjectClientConfig {
  baseUrl: string
  projectKey: string
  pluginId?: string
  pluginSecret?: string
  accessToken?: string
  userKey: string
  resolvePersonNames?: FeishuPersonNameResolver
}

export interface FeishuInboxRecord {
  externalId: string
  type: WorkItemType
  title: string
  description: string
  priority: Priority
  owner: string
  participants?: string
  updatedAt: string
}

export interface FeishuWorkItemField {
  field_key: string
  field_value: unknown
}

const RESOLUTION_FIELD_NAMES = {
  legacyBug: '是否遗留BUG',
  introduced: '是否修订引入',
  solution: '解决方案',
  rootCause: '根因分析',
  impact: '影响面分析',
} as const

const CLOSE_INTRODUCED_TEST_FIELD = {
  key: 'field_7999fc',
  yesOptionId: '9p3qi9dre',
  noOptionId: 'a6_qt0367',
} as const

export interface FeishuConnectionTest {
  projectKey: string
  projectName?: string
  requirementTypeKey: string
  defectTypeKey: string
}

export interface FeishuCloseWorkItemResult {
  stateKey: 'CLOSED'
  stateName: string
  alreadyClosed: boolean
  transitionIds: string[]
}

export class FeishuProjectError extends Error {
  readonly statusCode: number
  readonly code: string
  readonly details?: unknown

  constructor(message: string, statusCode = 502, code = 'FEISHU_API_ERROR', details?: unknown) {
    super(message)
    this.name = 'FeishuProjectError'
    this.statusCode = statusCode
    this.code = code
    this.details = details
  }
}

export function buildFeishuResolutionFields(
  metadata: unknown[],
  resolution: DefectResolution,
): FeishuWorkItemField[] {
  const fields = metadata
    .filter(isRecord)
    .map((field) => ({
      key: scalarText(field.field_key ?? field.key),
      name: scalarText(field.field_name ?? field.name),
      options: Array.isArray(field.option) ? field.option.filter(isRecord) : [],
    }))
    .filter((field) => field.key && field.name)

  const findField = (key: string, name: string) =>
    fields.find((field) => field.key === key) ?? fields.find((field) => field.name === name)
  const optionValue = (
    field: ReturnType<typeof findField>,
    name: string,
  ): unknown => {
    if (!field) return undefined
    const option = field.options.find((item) => scalarText(item.option_name ?? item.label) === name)
    const value = option ? scalarText(option.option_id ?? option.value) : ''
    return value ? { label: name, value } : undefined
  }

  const result: FeishuWorkItemField[] = []
  const add = (key: string, name: string, value: unknown) => {
    const field = findField(key, name)
    if (!field || value === undefined) return
    result.push({ field_key: field.key, field_value: value })
  }

  const legacy = findField('field_880d7e', RESOLUTION_FIELD_NAMES.legacyBug)
  const introduced = findField('field_e34974', RESOLUTION_FIELD_NAMES.introduced)
  add(
    'field_880d7e',
    RESOLUTION_FIELD_NAMES.legacyBug,
    optionValue(legacy, resolution.legacyBug ? '是' : '否'),
  )
  add(
    'field_e34974',
    RESOLUTION_FIELD_NAMES.introduced,
    optionValue(introduced, resolution.introduced ? '是' : '否'),
  )
  add('field_953b68', RESOLUTION_FIELD_NAMES.solution, resolution.solution?.trim())
  add('field_462c75', RESOLUTION_FIELD_NAMES.rootCause, resolution.rootCause?.trim())
  add('field_b70e69', RESOLUTION_FIELD_NAMES.impact, resolution.impact?.trim())
  return result
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unwrapData(payload: unknown): unknown {
  if (isRecord(payload) && 'data' in payload) return payload.data
  return payload
}

function extractItems(payload: unknown): unknown[] {
  const data = unwrapData(payload)
  if (Array.isArray(data)) return data
  if (!isRecord(data)) return []
  const keys = ['work_items', 'work_item_list', 'items', 'list', 'records', 'projects', 'fields']
  for (const key of keys) {
    const value = data[key]
    if (Array.isArray(value)) return value
  }
  return []
}

interface FeishuPage {
  items: unknown[]
  hasMore?: boolean
  total?: number
  pageSize?: number
  nextPageNum?: number
}

function optionalNumber(value: unknown): number | undefined {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function extractPage(payload: unknown): FeishuPage {
  const data = unwrapData(payload)
  const record = isRecord(data) ? data : {}
  const pagination = isRecord(record.pagination)
    ? record.pagination
    : isRecord(record.page_info)
      ? record.page_info
      : {}
  const hasMoreValue = pagination.has_more ?? record.has_more
  return {
    items: extractItems(payload),
    ...(typeof hasMoreValue === 'boolean' ? { hasMore: hasMoreValue } : {}),
    total: optionalNumber(pagination.total ?? pagination.total_count ?? record.total),
    pageSize: optionalNumber(pagination.page_size ?? record.page_size),
    nextPageNum: optionalNumber(
      pagination.next_page_num ?? pagination.next_page_number ?? record.next_page_num,
    ),
  }
}

function collectNamedArrays(value: unknown, name: string, output: unknown[] = []): unknown[] {
  if (Array.isArray(value)) {
    for (const item of value) collectNamedArrays(item, name, output)
    return output
  }
  if (!isRecord(value)) return output
  for (const [key, entry] of Object.entries(value)) {
    if (key === name && Array.isArray(entry)) {
      output.push(...entry)
      continue
    }
    collectNamedArrays(entry, name, output)
  }
  return output
}

function scalarText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = scalarText(item)
      if (text) return text
    }
    return ''
  }
  if (isRecord(value)) {
    for (const key of [
      'text',
      'label',
      'name',
      'name_cn',
      'name_en',
      'display_name',
      'title',
      'value',
      'user_key',
      'key',
      'email',
      'id',
    ]) {
      const text = scalarText(value[key])
      if (text) return text
    }
  }
  return ''
}

interface FeishuWorkflowConnection {
  transitionId: string
  stateKey: string
  stateName: string
}

interface FeishuWorkflowState {
  key: string
  name: string
}

function readStateRecord(value: unknown, allowKeyName = true): FeishuWorkflowState {
  if (typeof value === 'string') return { key: value.trim(), name: '' }
  if (!isRecord(value)) return { key: '', name: '' }
  const key = scalarText(
    value.state_key ?? value.workflow_state_key ?? value.status_key ?? (allowKeyName ? value.key : undefined),
  )
  const name = scalarText(
    value.state_name ?? value.workflow_state_name ?? value.status_name ?? (allowKeyName ? value.name : undefined),
  )
  return { key, name }
}

function extractWorkflowState(detail: unknown): FeishuWorkflowState {
  if (!isRecord(detail)) return { key: '', name: '' }
  const attribute = isRecord(detail.work_item_attribute) ? detail.work_item_attribute : undefined
  const workflow = isRecord(detail.workflow) ? detail.workflow : undefined
  const candidates: Array<{ value: unknown; allowKeyName: boolean }> = [
    { value: attribute?.work_item_status, allowKeyName: true },
    { value: detail.work_item_status, allowKeyName: true },
    { value: detail.workflow_state, allowKeyName: true },
    { value: detail.current_state, allowKeyName: true },
    { value: detail.current_node, allowKeyName: true },
    { value: detail.state, allowKeyName: true },
    { value: detail.status, allowKeyName: true },
    { value: workflow?.current_state, allowKeyName: true },
    { value: workflow?.state, allowKeyName: true },
    { value: workflow, allowKeyName: true },
  ]
  for (const candidate of candidates) {
    const state = readStateRecord(candidate.value, candidate.allowKeyName)
    if (state.key || state.name) return state
  }

  const findExplicitState = (value: unknown, depth = 0): FeishuWorkflowState => {
    if (depth > 5 || !isRecord(value)) return { key: '', name: '' }
    const direct = readStateRecord(value, false)
    if (direct.key || direct.name) return direct
    for (const [key, entry] of Object.entries(value)) {
      if (['fields', 'work_item_fields', 'field_values', 'connections'].includes(key)) continue
      const nested = findExplicitState(entry, depth + 1)
      if (nested.key || nested.name) return nested
    }
    return { key: '', name: '' }
  }
  return findExplicitState(detail)
}

function isResolvedWorkflowState(state: FeishuWorkflowState): boolean {
  return state.key.toUpperCase() === 'RESOLVED' || /^已解决$|^resolved$/i.test(state.name.trim())
}

function isClosedWorkflowState(state: FeishuWorkflowState): boolean {
  return state.key.toUpperCase() === 'CLOSED' || /已关闭|^关闭$|^closed$/i.test(state.name.trim())
}

function workflowConnections(payload: unknown): FeishuWorkflowConnection[] {
  return collectNamedArrays(payload, 'connections')
    .filter(isRecord)
    .map((connection) => ({
      transitionId: scalarText(connection.transition_id ?? connection.id),
      stateName: scalarText(
        connection.state_name ?? connection.to_state_name ?? connection.name,
      ),
      stateKey: scalarText(connection.state_key ?? connection.to_state_key),
    }))
    .filter((connection) => connection.transitionId !== '')
}

function selectWorkflowConnection(
  connections: FeishuWorkflowConnection[],
  predicate: (state: FeishuWorkflowState) => boolean,
  preferredTransitionId?: string,
): FeishuWorkflowConnection | undefined {
  const matches = connections.filter((connection) =>
    predicate({ key: connection.stateKey, name: connection.stateName }),
  )
  if (preferredTransitionId) {
    const preferred = matches.find((connection) => connection.transitionId === preferredTransitionId)
    if (preferred) return preferred
  }
  return matches[0]
}

function introducedLabelFromFields(fields?: FeishuWorkItemField[]): '是' | '否' | undefined {
  const field = fields?.find((item) => item.field_key === 'field_e34974')
  if (!field) return undefined
  const value = field.field_value
  const label = isRecord(value)
    ? scalarText(value.label ?? value.name ?? value.text)
    : scalarText(value)
  if (label === '是' || /^(true|yes)$/i.test(label)) return '是'
  if (label === '否' || /^(false|no)$/i.test(label)) return '否'
  return undefined
}

function closeConfirmationFields(
  detail: unknown,
  resolutionFields?: FeishuWorkItemField[],
): FeishuWorkItemField[] {
  if (!isRecord(detail)) return []
  const existing = fieldMapOf(detail).get(CLOSE_INTRODUCED_TEST_FIELD.key)
  if (scalarText(existing)) return []
  const introduced = introducedLabelFromFields(resolutionFields)
  if (!introduced) return []
  return [{
    field_key: CLOSE_INTRODUCED_TEST_FIELD.key,
    field_value: {
      label: introduced,
      value: introduced === '是'
        ? CLOSE_INTRODUCED_TEST_FIELD.yesOptionId
        : CLOSE_INTRODUCED_TEST_FIELD.noOptionId,
    },
  }]
}

function mergeFields(
  first?: FeishuWorkItemField[],
  second?: FeishuWorkItemField[],
): FeishuWorkItemField[] {
  const merged = new Map<string, FeishuWorkItemField>()
  for (const field of [...(first ?? []), ...(second ?? [])]) merged.set(field.field_key, field)
  return [...merged.values()]
}

function joinedText(value: unknown): string {
  return personDisplayText(value)
}

function mergeJoinedText(...values: string[]): string {
  return mergePersonDisplayText(...values)
}

function numericUserKeys(items: readonly FeishuInboxRecord[]): string[] {
  const keys = new Set<string>()
  for (const item of items) {
    for (const value of [item.owner, item.participants ?? '']) {
      for (const token of value.split(/[,，]/)) {
        const key = token.trim()
        if (NUMERIC_USER_KEY_PATTERN.test(key)) keys.add(key)
      }
    }
  }
  return [...keys]
}

function normalizedResolvedNames(
  names: ReadonlyMap<string, string>,
): Map<string, string> {
  const resolved = new Map<string, string>()
  for (const [key, value] of names.entries()) {
    if (!NUMERIC_USER_KEY_PATTERN.test(key)) continue
    const name = mergePersonDisplayText(value)
    if (name && name !== key) resolved.set(key, name)
  }
  return resolved
}

function replaceResolvedUserKeys(
  value: string,
  names: ReadonlyMap<string, string>,
): string {
  const tokens = value
    .split(/[,，]/)
    .map((token) => token.trim())
    .filter(Boolean)
    .map((token) => names.get(token) ?? token)
  return mergePersonDisplayText(...tokens)
}

function roleOwnersText(value: unknown): string {
  if (Array.isArray(value)) {
    return mergeJoinedText(
      ...value.map((entry) => {
        if (isRecord(entry)) return joinedText(entry.owners ?? entry.members)
        return joinedText(entry)
      }),
    )
  }
  if (isRecord(value)) return joinedText(value.owners ?? value.members)
  return joinedText(value)
}

function findJoinedValue(
  raw: Record<string, unknown>,
  fields: Map<string, unknown>,
  keys: string[],
): string {
  for (const key of keys) {
    const mapped = joinedText(fields.get(key))
    if (mapped) return mapped
  }
  for (const key of keys) {
    const direct = joinedText(raw[key])
    if (direct) return direct
  }
  return ''
}

function fieldMapOf(raw: Record<string, unknown>): Map<string, unknown> {
  const result = new Map<string, unknown>()
  const sources = [
    raw.work_item_attribute,
    raw.fields,
    raw.work_item_fields,
    raw.field_values,
    raw.field_value_pairs,
    raw.custom_fields,
  ]
  for (const source of sources) {
    if (Array.isArray(source)) {
      for (const field of source) {
        if (!isRecord(field)) continue
        const value = field.field_value ?? field.value ?? field.text ?? field.label
        for (const key of [
          field.field_key,
          field.field_alias,
          field.key,
          field.name,
          field.field_name,
        ]) {
          const text = scalarText(key)
          if (text) result.set(text, value)
        }
      }
      continue
    }
    if (isRecord(source)) {
      for (const [key, value] of Object.entries(source)) result.set(key, value)
    }
  }
  return result
}

function findValue(
  raw: Record<string, unknown>,
  fields: Map<string, unknown>,
  keys: string[],
): string {
  for (const key of keys) {
    const mapped = scalarText(fields.get(key))
    if (mapped) return mapped
  }
  for (const key of keys) {
    const direct = scalarText(raw[key])
    if (direct) return direct
  }
  return ''
}

function recordId(raw: Record<string, unknown>): string {
  const nested = isRecord(raw.work_item) ? raw.work_item : undefined
  const attribute = isRecord(raw.work_item_attribute) ? raw.work_item_attribute : undefined
  return scalarText(
    raw.id ??
      raw.work_item_id ??
      raw.workItemId ??
      nested?.id ??
      nested?.work_item_id ??
      attribute?.work_item_id ??
      attribute?.id,
  )
}

function currentNodeOwners(raw: Record<string, unknown>): string {
  const nodes = [
    ...(Array.isArray(raw.current_nodes) ? raw.current_nodes : []),
    ...(Array.isArray(raw.work_item_current_node) ? raw.work_item_current_node : []),
  ]
  return mergeJoinedText(
    ...nodes
      .filter(isRecord)
      .map((node) => joinedText(node.owners)),
  )
}

function roleMemberOwners(raw: Record<string, unknown>): string {
  const attribute = isRecord(raw.work_item_attribute) ? raw.work_item_attribute : undefined
  const roles = Array.isArray(attribute?.role_members) ? attribute.role_members : []
  return mergeJoinedText(
    ...roles
      .filter(isRecord)
      .map((role) => joinedText(role.members)),
  )
}

function normalizePriority(value: string): Priority {
  const text = value.toLowerCase()
  if (/紧急|urgent|critical|blocker|p0|最高|严重/.test(text)) return '紧急'
  if (/高|high|major|p1/.test(text)) return '高'
  if (/低|low|minor|trivial|p3/.test(text)) return '低'
  return '中'
}

function normalizeTimestamp(value: unknown): string {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) {
    const numeric = Number(value)
    const milliseconds = numeric > 10_000_000_000 ? numeric : numeric * 1000
    const date = new Date(milliseconds)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
  }
  if (typeof value === 'string' && value.trim()) {
    const date = new Date(value)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
  }
  return nowIso()
}

function mapWorkItem(
  raw: unknown,
  type: WorkItemType,
  projectKey: string,
  typeKey: string,
  defaultOwner: string,
): FeishuInboxRecord | undefined {
  if (!isRecord(raw)) return undefined
  const id = recordId(raw)
  if (!id) return undefined
  const fields = fieldMapOf(raw)
  const title = findValue(raw, fields, [
    'name',
    'title',
    'summary',
    'work_item_name',
    'work_item_title',
  ])
  if (!title) return undefined
  const description = findValue(raw, fields, [
    'description',
    'desc',
    'detail',
    'content',
    'requirement_description',
  ])
  const priorityText = findValue(raw, fields, [
    'priority',
    'priority_key',
    'priority_level',
    'severity',
  ])
  const owner = findJoinedValue(raw, fields, [
    'current_status_operator',
    'owner',
    'assignee',
    'assignee_key',
    'user_key',
    'created_by',
  ]) || currentNodeOwners(raw)
  const attribute = isRecord(raw.work_item_attribute) ? raw.work_item_attribute : undefined
  const participants = mergeJoinedText(
    findJoinedValue(raw, fields, [
      'all_participate_persons',
      '全部人员',
      'participants',
    ]),
    roleOwnersText(fields.get('role_owners') ?? raw.role_owners),
    roleMemberOwners(raw),
    currentNodeOwners(raw),
  )
  const updatedAt = normalizeTimestamp(
    raw.updated_at ??
      raw.update_time ??
      raw.updatedAt ??
      raw.modified_at ??
      attribute?.update_time ??
      attribute?.updated_at,
  )

  return {
    externalId: `${projectKey}:${typeKey}:${id}`,
    type,
    title,
    description: description || title,
    priority: normalizePriority(priorityText),
    owner: owner || defaultOwner,
    ...(participants ? { participants } : {}),
    updatedAt,
  }
}

function mergeWorkItems(summaries: unknown[], details: unknown[]): unknown[] {
  if (summaries.length === 0) return details
  if (details.length === 0) return summaries
  const byId = new Map<string, Record<string, unknown>>()
  for (const detail of details) {
    if (!isRecord(detail)) continue
    const id = recordId(detail)
    if (id) byId.set(id, detail)
  }
  return summaries.map((summary) => {
    if (!isRecord(summary)) return summary
    const id = recordId(summary)
    const detail = id ? byId.get(id) : undefined
    return detail ? { ...summary, ...detail } : summary
  })
}

export class FeishuProjectClient {
  private readonly config: FeishuProjectClientConfig
  private readonly tokenCacheKey: string

  constructor(config: FeishuProjectClientConfig) {
    this.config = config
    this.tokenCacheKey = createHash('sha256')
      .update(
        `${config.baseUrl}|${config.projectKey}|${config.pluginId ?? ''}|${config.pluginSecret ?? ''}|${config.accessToken ?? ''}`,
      )
      .digest('hex')
  }

  private path(path: string): string {
    return `${this.config.baseUrl.replace(/\/$/, '')}${path}`
  }

  private async request(
    path: string,
    init: RequestInit,
    token?: string,
  ): Promise<unknown> {
    let response: Response
    try {
      response = await fetch(this.path(path), {
        ...init,
        headers: {
          accept: 'application/json',
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(token ? { 'X-PLUGIN-TOKEN': token } : {}),
          ...(token && this.config.userKey ? { 'X-USER-KEY': this.config.userKey } : {}),
          ...init.headers,
        },
        signal: AbortSignal.timeout(15_000),
      })
    } catch (error) {
      throw new FeishuProjectError(
        `无法连接飞书项目：${error instanceof Error ? error.message : '网络错误'}`,
        502,
        'FEISHU_NETWORK_ERROR',
      )
    }

    const text = await response.text()
    let payload: unknown = null
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch {
        payload = { message: text }
      }
    }

    if (!response.ok) {
      const record = isRecord(payload) ? payload : {}
      const error = isRecord(record.error) ? record.error : undefined
      const message =
        scalarText(error?.msg ?? record.err_msg ?? record.message) || `HTTP ${response.status}`
      throw new FeishuProjectError(message, response.status, 'FEISHU_API_ERROR', payload)
    }

    if (isRecord(payload)) {
      const error = isRecord(payload.error) ? payload.error : undefined
      const code = error?.code ?? payload.err_code ?? payload.code
      if (typeof code === 'number' && code !== 0) {
        const message =
          scalarText(error?.msg ?? payload.err_msg ?? payload.message) ||
          `飞书项目接口返回错误码 ${code}`
        throw new FeishuProjectError(message, 502, 'FEISHU_API_ERROR', payload)
      }
    }

    return payload
  }

  private async getPluginToken(): Promise<string> {
    if (this.config.accessToken) return this.config.accessToken
    const cached = tokenCache.get(this.tokenCacheKey)
    if (cached && cached.expiresAt > Date.now()) return cached.token

    if (!this.config.pluginId || !this.config.pluginSecret) {
      throw new FeishuProjectError(
        '缺少飞书项目访问 Token 或 Plugin 凭证',
        401,
        'FEISHU_CREDENTIALS_MISSING',
      )
    }

    const payload = await this.request('/open_api/authen/plugin_token', {
      method: 'POST',
      body: JSON.stringify({
        plugin_id: this.config.pluginId,
        plugin_secret: this.config.pluginSecret,
        type: 0,
      }),
    })
    const data = unwrapData(payload)
    if (!isRecord(data)) {
      throw new FeishuProjectError('飞书项目 Token 响应格式异常', 502, 'FEISHU_TOKEN_INVALID')
    }
    const token = scalarText(data.token)
    const expireSeconds = Number(data.expire_time ?? data.expire)
    if (!token) {
      throw new FeishuProjectError('飞书项目未返回 plugin_token', 502, 'FEISHU_TOKEN_INVALID')
    }
    const expiresAt =
      Date.now() +
      Math.max(60_000, (Number.isFinite(expireSeconds) ? expireSeconds : 3600) * 1000 - TOKEN_REFRESH_MARGIN_MS)
    tokenCache.set(this.tokenCacheKey, { token, expiresAt })
    return token
  }

  private async authorizedRequest(path: string, init: RequestInit): Promise<unknown> {
    const token = await this.getPluginToken()
    return this.request(path, init, token)
  }

  async testConnection(requirementTypeKey: string, defectTypeKey: string): Promise<FeishuConnectionTest> {
    const token = await this.getPluginToken()
    const detail = await this.request(
      '/open_api/projects/detail',
      {
        method: 'POST',
        body: JSON.stringify({
          project_keys: [this.config.projectKey],
          simple_names: [this.config.projectKey],
          ...(this.config.userKey ? { user_key: this.config.userKey } : {}),
        }),
      },
      token,
    )
    const detailData = unwrapData(detail)
    const detailRows = extractItems(detailData)
    const projectMapEntries = isRecord(detailData)
      ? Object.values(detailData).filter((value): value is Record<string, unknown> =>
          isRecord(value),
        )
      : []
    const projectMapEntry =
      projectMapEntries.find((entry) => {
        return [entry.project_key, entry.simple_name, entry.key].some(
          (value) => scalarText(value) === this.config.projectKey,
        )
      }) ?? projectMapEntries[0]
    if (isRecord(projectMapEntry)) {
      const projectName = scalarText(
        projectMapEntry.name ?? projectMapEntry.project_name ?? projectMapEntry.title,
      )
      for (const typeKey of [requirementTypeKey, defectTypeKey]) {
        await this.request(
          `/open_api/${encodeURIComponent(this.config.projectKey)}/work_item/${encodeURIComponent(typeKey)}/meta`,
          { method: 'GET' },
          token,
        )
      }
      return {
        projectKey: this.config.projectKey,
        projectName: projectName || undefined,
        requirementTypeKey,
        defectTypeKey,
      }
    }
    const project = detailRows.find((row) => {
      if (!isRecord(row)) return false
      return scalarText(row.project_key ?? row.simple_name ?? row.key) === this.config.projectKey
    })
    const directProject =
      isRecord(detailData) &&
      scalarText(detailData.project_key ?? detailData.simple_name ?? detailData.key) ===
        this.config.projectKey
    if (!project && !directProject) {
      throw new FeishuProjectError(
        `飞书项目 ${this.config.projectKey} 不存在或当前服务账号无权访问`,
        422,
        'FEISHU_PROJECT_NOT_ACCESSIBLE',
        detail,
      )
    }

    for (const typeKey of [requirementTypeKey, defectTypeKey]) {
      await this.request(
        `/open_api/${encodeURIComponent(this.config.projectKey)}/work_item/${encodeURIComponent(typeKey)}/meta`,
        { method: 'GET' },
        token,
      )
    }

    const projectRecord = isRecord(project) ? project : isRecord(detailData) ? detailData : undefined
    const projectName = projectRecord
      ? scalarText(projectRecord.name ?? projectRecord.project_name ?? projectRecord.title)
      : undefined
    return {
      projectKey: this.config.projectKey,
      projectName: projectName || undefined,
      requirementTypeKey,
      defectTypeKey,
    }
  }

  private async listWorkItemPage(typeKey: string, pageNum: number): Promise<FeishuPage> {
    const payload = await this.authorizedRequest(
      `/open_api/${encodeURIComponent(this.config.projectKey)}/work_item/filter`,
      {
        method: 'POST',
        body: JSON.stringify({
          work_item_type_keys: [typeKey],
          page_num: pageNum,
          page_size: DEFAULT_PAGE_SIZE,
        }),
      },
    )
    return extractPage(payload)
  }

  private async queryWorkItems(typeKey: string, ids: string[]): Promise<unknown[]> {
    const numericIds = ids.map((id) => Number(id)).filter((id) => Number.isFinite(id))
    if (numericIds.length === 0) return []
    const payload = await this.authorizedRequest(
      `/open_api/${encodeURIComponent(this.config.projectKey)}/work_item/${encodeURIComponent(typeKey)}/query`,
      {
        method: 'POST',
        body: JSON.stringify({
          work_item_ids: numericIds,
          expand: {
            need_workflow: true,
            need_multi_text: true,
            need_user_detail: true,
          },
        }),
      },
    )
    return extractItems(payload)
  }

  private async listWorkItems(typeKey: string): Promise<unknown[]> {
    const summaries: unknown[] = []
    const seenIds = new Set<string>()
    let pageNum = 1
    for (let requestCount = 1; requestCount <= MAX_PAGES; requestCount += 1) {
      const page = await this.listWorkItemPage(typeKey, pageNum)
      if (page.items.length === 0) break

      const before = summaries.length
      for (const row of page.items) {
        const id = isRecord(row) ? recordId(row) : ''
        if (id && seenIds.has(id)) continue
        if (id) seenIds.add(id)
        summaries.push(row)
      }
      // A server that ignores page_num commonly repeats the first page. Stop instead of looping.
      if (summaries.length === before) break
      if (page.hasMore === false) break
      if (page.total !== undefined && summaries.length >= page.total) break

      const nextPageNum = page.nextPageNum
      if (nextPageNum !== undefined && nextPageNum > pageNum) {
        pageNum = nextPageNum
      } else {
        pageNum += 1
      }
    }

    const details: unknown[] = []
    for (let index = 0; index < summaries.length; index += 50) {
      const chunk = summaries.slice(index, index + 50)
      const ids = chunk
        .map((row) => (isRecord(row) ? recordId(row) : ''))
        .filter(Boolean)
      if (ids.length === 0) continue
      try {
        details.push(...(await this.queryWorkItems(typeKey, ids)))
      } catch {
        // The filter endpoint is enough to populate the inbox when detail access is unavailable.
      }
    }
    return mergeWorkItems(summaries, details)
  }

  async fetchInboxItems(
    requirementTypeKey: string,
    defectTypeKey: string,
    defaultOwner: string,
  ): Promise<{
    items: FeishuInboxRecord[]
    fetched: number
    skipped: number
    warnings: string[]
  }> {
    const result: FeishuInboxRecord[] = []
    const warnings: string[] = []
    let fetched = 0

    for (const [type, typeKey] of [
      ['requirement', requirementTypeKey],
      ['defect', defectTypeKey],
    ] as const) {
      const rawItems = await this.listWorkItems(typeKey)
      fetched += rawItems.length
      for (const raw of rawItems) {
        const mapped = mapWorkItem(raw, type, this.config.projectKey, typeKey, defaultOwner)
        if (mapped) result.push(mapped)
      }
    }

    const pendingKeys = numericUserKeys(result)
    if (pendingKeys.length > 0) {
      const resolver = this.config.resolvePersonNames
      if (!resolver) {
        warnings.push('未配置人员姓名解析器，将保留用户编号')
      } else {
        try {
          const resolved = normalizedResolvedNames(await resolver(pendingKeys))
          for (const item of result) {
            item.owner = replaceResolvedUserKeys(item.owner, resolved)
            if (item.participants) {
              item.participants = replaceResolvedUserKeys(item.participants, resolved)
            }
          }
          const unresolvedCount = pendingKeys.filter((key) => !resolved.has(key)).length
          if (unresolvedCount > 0) {
            warnings.push(`有 ${unresolvedCount} 个用户编号未解析到姓名，将保留用户编号`)
          }
        } catch (error) {
          warnings.push(
            `人员姓名解析失败，将保留用户编号：${
              error instanceof Error ? error.message : String(error)
            }`,
          )
        }
      }
    }

    return {
      items: result,
      fetched,
      skipped: fetched - result.length,
      warnings: [...new Set(warnings)],
    }
  }

  async closeWorkItem(
    projectKey: string,
    typeKey: string,
    workItemId: string,
    closeTransitionId?: string,
    fields?: FeishuWorkItemField[],
  ): Promise<FeishuCloseWorkItemResult> {
    const preferredTransitionId = closeTransitionId?.trim() || undefined
    if (preferredTransitionId && !Number.isFinite(Number(preferredTransitionId))) {
      throw new FeishuProjectError('关闭流转 ID 必须是数字', 422, 'FEISHU_CLOSE_TRANSITION_INVALID')
    }

    const detail = await this.getWorkItemDetail(projectKey, typeKey, workItemId)
    const currentState = extractWorkflowState(detail)
    if (isClosedWorkflowState(currentState)) {
      return {
        stateKey: 'CLOSED',
        stateName: currentState.name || '已关闭',
        alreadyClosed: true,
        transitionIds: [],
      }
    }

    let connections = await this.queryWorkflowConnections(projectKey, typeKey, workItemId)
    let closedTransition = selectWorkflowConnection(
      connections,
      isClosedWorkflowState,
      preferredTransitionId,
    )
    const resolvedTransition = selectWorkflowConnection(
      connections,
      isResolvedWorkflowState,
      preferredTransitionId,
    )
    if (!closedTransition && !resolvedTransition) {
      throw new FeishuProjectError(
        '飞书工作流中未找到流转到“已解决”或“已关闭”的操作',
        422,
        'FEISHU_CLOSE_TRANSITION_MISSING',
      )
    }

    const transitionIds: string[] = []
    let resolutionFieldsSent = false
    if (!closedTransition && resolvedTransition) {
      await this.changeWorkItemState(
        projectKey,
        typeKey,
        workItemId,
        resolvedTransition.transitionId,
        fields,
      )
      transitionIds.push(resolvedTransition.transitionId)
      resolutionFieldsSent = true
      connections = await this.queryWorkflowConnections(projectKey, typeKey, workItemId)
      closedTransition = selectWorkflowConnection(
        connections,
        isClosedWorkflowState,
        preferredTransitionId,
      )
    }

    if (!closedTransition) {
      throw new FeishuProjectError(
        '飞书工作流中未找到流转到“已关闭”的操作，缺陷仍停留在已解决状态',
        422,
        'FEISHU_CLOSE_TRANSITION_MISSING',
      )
    }

    const closeFields = closeConfirmationFields(detail, fields)
    const finalCloseFields = mergeFields(
      resolutionFieldsSent ? undefined : fields,
      closeFields,
    )
    await this.changeWorkItemState(
      projectKey,
      typeKey,
      workItemId,
      closedTransition.transitionId,
      finalCloseFields,
    )
    transitionIds.push(closedTransition.transitionId)

    const closedDetail = await this.getWorkItemDetail(projectKey, typeKey, workItemId)
    const closedState = extractWorkflowState(closedDetail)
    if ((closedState.key || closedState.name) && !isClosedWorkflowState(closedState)) {
      throw new FeishuProjectError(
        `飞书缺陷关闭流转已提交，但当前状态仍为：${closedState.name || closedState.key}`,
        502,
        'FEISHU_CLOSE_NOT_CONFIRMED',
      )
    }
    return {
      stateKey: 'CLOSED',
      stateName: closedState.name || closedTransition.stateName || '已关闭',
      alreadyClosed: false,
      transitionIds,
    }
  }

  async getWorkItemFieldMetadata(typeKey: string): Promise<unknown[]> {
    const payload = await this.authorizedRequest(
      `/open_api/${encodeURIComponent(this.config.projectKey)}/work_item/${encodeURIComponent(typeKey)}/meta`,
      { method: 'GET' },
    )
    return extractItems(payload)
  }

  private async getWorkItemDetail(
    projectKey: string,
    typeKey: string,
    workItemId: string,
  ): Promise<Record<string, unknown>> {
    const numericId = Number(workItemId)
    const payload = await this.authorizedRequest(
      `/open_api/${encodeURIComponent(projectKey)}/work_item/${encodeURIComponent(typeKey)}/query`,
      {
        method: 'POST',
        body: JSON.stringify({
          work_item_ids: [Number.isFinite(numericId) ? numericId : workItemId],
          expand: {
            need_workflow: true,
            need_multi_text: true,
            need_user_detail: false,
          },
        }),
      },
    )
    const items = extractItems(payload).filter(isRecord)
    return items.find((item) => recordId(item) === workItemId) ?? items[0] ?? {}
  }

  private async queryWorkflowConnections(
    projectKey: string,
    typeKey: string,
    workItemId: string,
  ): Promise<FeishuWorkflowConnection[]> {
    const payload = await this.authorizedRequest(
      `/open_api/${encodeURIComponent(projectKey)}/work_item/${encodeURIComponent(typeKey)}/${encodeURIComponent(workItemId)}/workflow/query`,
      { method: 'POST', body: JSON.stringify({}) },
    )
    return workflowConnections(payload)
  }

  private async changeWorkItemState(
    projectKey: string,
    typeKey: string,
    workItemId: string,
    transitionId: string,
    fields?: FeishuWorkItemField[],
  ): Promise<void> {
    const numericTransitionId = Number(transitionId)
    if (!Number.isFinite(numericTransitionId)) {
      throw new FeishuProjectError('关闭流转 ID 必须是数字', 422, 'FEISHU_CLOSE_TRANSITION_INVALID')
    }
    await this.authorizedRequest(
      `/open_api/${encodeURIComponent(projectKey)}/workflow/${encodeURIComponent(typeKey)}/${encodeURIComponent(workItemId)}/node/state_change`,
      {
        method: 'POST',
        body: JSON.stringify({
          transition_id: numericTransitionId,
          ...(fields && fields.length > 0 ? { fields } : {}),
        }),
      },
    )
  }
}
