import type { AppDatabase } from '../db/database.js'
import { defaultOwnerUserId } from '../db/ownership.js'
import { nextSequence } from '../db/sequences.js'
import { conflict, notFound, unprocessable } from '../domain/errors.js'
import { formatDisplayTime, nowIso } from '../domain/time.js'
import type {
  DefectResolution,
  Priority,
  WorkItem,
  WorkItemStatus,
  WorkItemType,
} from '../domain/types.js'
import { optionalText, oneOf, requiredText } from '../domain/validation.js'
import { requirementDeliveryContextIssue } from '../../src/deliveryContext.js'
import {
  mergeReadableParticipants,
  preferReadableOwner,
} from './personDisplay.js'

const workItemTypes = ['requirement', 'defect'] as const
const priorities = ['紧急', '高', '中', '低'] as const

interface WorkItemRow {
  id: string
  type: WorkItemType
  title: string
  description: string
  priority: Priority
  status: WorkItemStatus
  repo_id: string
  branch: string
  owner: string
  participants: string | null
  source: 'local' | 'feishu' | 'ruijie'
  external_id: string | null
  feishu_status: string | null
  project_line: string | null
  design_reference: string | null
  requirement_breakdown: string | null
  defect_note: string | null
  delivery_resolution: string | null
  requirement_screenshot_count: number
  created_at: string
  updated_at: string
}

export interface WorkItemInput {
  type: unknown
  title: unknown
  description: unknown
  priority: unknown
  repoId: unknown
  branch?: unknown
  owner: unknown
  source?: unknown
  externalId?: unknown
  designReference?: unknown
  requirementBreakdown?: unknown
}

export interface SyncedFeishuWorkItem {
  externalId: string
  type: WorkItemType
  title: string
  description: string
  priority: Priority
  owner: string
  participants?: string
  updatedAt: string
  status?: WorkItemStatus
  feishuStatus?: string
  projectLine?: string
}

export interface SyncedRuijieWorkItem {
  externalId: string
  type: WorkItemType
  title: string
  description: string
  priority: Priority
  owner: string
  updatedAt: string
  projectLine?: string
}

export interface WorkItemUpsertResult {
  created: number
  updated: number
}

export interface FeishuReconcileResult {
  archived: number
  inboxRemoved: number
}

function externalIdentity(externalId: string): string {
  const parts = externalId.split(':').filter(Boolean)
  return parts.length >= 2 ? parts.slice(-2).join(':') : externalId
}

function parseDefectResolution(value: string | null): DefectResolution | undefined {
  if (!value) return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const record = parsed as Record<string, unknown>
    const resolution: DefectResolution = {}
    if (typeof record.legacyBug === 'boolean') resolution.legacyBug = record.legacyBug
    if (typeof record.introduced === 'boolean') resolution.introduced = record.introduced
    if (typeof record.solution === 'string') resolution.solution = record.solution
    if (typeof record.rootCause === 'string') resolution.rootCause = record.rootCause
    if (typeof record.impact === 'string') resolution.impact = record.impact
    return Object.keys(resolution).length > 0 ? resolution : undefined
  } catch {
    return undefined
  }
}

function normalizeDefectResolution(value: unknown): DefectResolution | undefined {
  if (value === undefined) return undefined
  if (value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw unprocessable('飞书缺陷解决信息格式不正确')
  }
  const record = value as Record<string, unknown>
  const resolution: DefectResolution = {}
  if (record.legacyBug !== undefined) {
    if (typeof record.legacyBug !== 'boolean') {
      throw unprocessable('是否遗留BUG必须是布尔值')
    }
    resolution.legacyBug = record.legacyBug
  }
  if (record.introduced !== undefined) {
    if (typeof record.introduced !== 'boolean') {
      throw unprocessable('是否修订引入必须是布尔值')
    }
    resolution.introduced = record.introduced
  }
  const solution = optionalText(record.solution, '解决方案', 10_000)
  const rootCause = optionalText(record.rootCause, '根因分析', 10_000)
  const impact = optionalText(record.impact, '影响面分析', 10_000)
  if (solution) resolution.solution = solution
  if (rootCause) resolution.rootCause = rootCause
  if (impact) resolution.impact = impact
  return Object.keys(resolution).length > 0 ? resolution : undefined
}

function rowToWorkItem(row: WorkItemRow): WorkItem {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    description: row.description,
    priority: row.priority,
    status: row.status,
    repoId: row.repo_id,
    branch: row.branch,
    owner: row.owner,
    participants: row.participants ?? undefined,
    updatedAt: formatDisplayTime(row.updated_at),
    createdAt: row.created_at.slice(0, 10),
    source: row.source,
    externalId: row.external_id ?? undefined,
    feishuStatus: row.feishu_status ?? undefined,
    projectLine: row.project_line ?? undefined,
    designReference: row.design_reference ?? undefined,
    requirementBreakdown: row.requirement_breakdown || undefined,
    defectNote: row.defect_note || undefined,
    defectResolution: parseDefectResolution(row.delivery_resolution),
    requirementScreenshotCount: Number(row.requirement_screenshot_count ?? 0),
  }
}

function selectSql(): string {
  return `SELECT id, type, title, description, priority, status, repo_id, branch, owner,
                 participants, source, external_id, feishu_status, project_line, design_reference,
                 requirement_breakdown, defect_note, delivery_resolution,
                 (SELECT COUNT(*) FROM work_item_attachments
                  WHERE work_item_attachments.work_item_id = work_items.id)
                   AS requirement_screenshot_count,
                 created_at, updated_at
          FROM work_items`
}

export function listWorkItems(db: AppDatabase, ownerUserId?: string): WorkItem[] {
  const query = `${selectSql()} WHERE archived_at IS NULL${
    ownerUserId === undefined ? '' : ' AND owner_user_id = ?'
  } ORDER BY created_at DESC, id DESC`
  const rows = (ownerUserId === undefined
    ? db.prepare(query).all()
    : db.prepare(query).all(ownerUserId)) as WorkItemRow[]
  return rows.map(rowToWorkItem)
}

export function listWorkItemSummaries(db: AppDatabase, ownerUserId?: string): WorkItem[] {
  const query =
      `SELECT id, type, title, '' AS description, priority, status, repo_id, branch, owner,
              participants, source, external_id, feishu_status, project_line, design_reference,
              '' AS requirement_breakdown, defect_note, delivery_resolution,
              (SELECT COUNT(*) FROM work_item_attachments
               WHERE work_item_attachments.work_item_id = work_items.id)
                AS requirement_screenshot_count,
              created_at, updated_at
       FROM work_items
       WHERE archived_at IS NULL${ownerUserId === undefined ? '' : ' AND owner_user_id = ?'}
       ORDER BY created_at DESC, id DESC`
  const rows = (ownerUserId === undefined
    ? db.prepare(query).all()
    : db.prepare(query).all(ownerUserId)) as WorkItemRow[]
  return rows.map(rowToWorkItem)
}

export function getWorkItem(db: AppDatabase, id: string, ownerUserId?: string): WorkItem {
  const query = `${selectSql()} WHERE id = ? AND archived_at IS NULL${
    ownerUserId === undefined ? '' : ' AND owner_user_id = ?'
  }`
  const row = (ownerUserId === undefined
    ? db.prepare(query).get(id)
    : db.prepare(query).get(id, ownerUserId)) as WorkItemRow | undefined
  if (!row) throw notFound('工作项')
  return rowToWorkItem(row)
}

export interface WorkItemDeliveryContextInput {
  requirementBreakdown?: unknown
  designReference?: unknown
  defectNote?: unknown
  defectResolution?: unknown
}

export interface WorkItemDeliveryContext {
  workItem: WorkItem
  requirementBreakdown?: string
  designReference?: string
  defectNote?: string
  defectResolution?: DefectResolution
  feishuWriteback?: 'direct' | 'cli'
}

export function getWorkItemDeliveryContext(
  db: AppDatabase,
  id: string,
  ownerUserId?: string,
): WorkItemDeliveryContext {
  const workItem = getWorkItem(db, id, ownerUserId)
  const owner = db
    .prepare('SELECT owner_user_id FROM work_items WHERE id = ?')
    .get(id) as { owner_user_id: string } | undefined
  const hasDirectIntegration = workItem.source === 'feishu' && Boolean(
    db
      .prepare('SELECT 1 FROM feishu_integrations WHERE owner_user_id = ? LIMIT 1')
      .get(owner?.owner_user_id ?? '') as unknown,
  )
  return {
    workItem,
    requirementBreakdown: workItem.requirementBreakdown,
    designReference: workItem.designReference,
    defectNote: workItem.defectNote,
    defectResolution: workItem.defectResolution,
    feishuWriteback: workItem.source === 'feishu'
      ? hasDirectIntegration ? 'direct' : 'cli'
      : undefined,
  }
}

export function saveWorkItemDeliveryContext(
  db: AppDatabase,
  id: string,
  rawInput: WorkItemDeliveryContextInput,
  ownerUserId?: string,
): WorkItemDeliveryContext {
  const workItem = getWorkItem(db, id, ownerUserId)
  const current = getWorkItemDeliveryContext(db, id, ownerUserId)
  const requirementBreakdown =
    rawInput.requirementBreakdown === undefined
      ? current.requirementBreakdown
      : optionalText(rawInput.requirementBreakdown, '需求拆解', 20_000)
  const designReference =
    rawInput.designReference === undefined
      ? current.designReference
      : optionalText(rawInput.designReference, '设计稿链接或本地路径', 2_000)
  const defectNote =
    rawInput.defectNote === undefined
      ? current.defectNote
      : optionalText(rawInput.defectNote, '缺陷说明', 20_000)
  const defectResolution =
    rawInput.defectResolution === undefined
      ? current.defectResolution
      : normalizeDefectResolution(rawInput.defectResolution)

  if (workItem.type === 'requirement') {
    const issue = requirementDeliveryContextIssue({
      requirementBreakdown,
      designReference,
    })
    if (issue) throw unprocessable(issue)
  }

  const now = nowIso()
  db.transaction(() => {
    db.prepare(
      `UPDATE work_items
       SET requirement_breakdown = ?, design_reference = ?, defect_note = ?,
           delivery_resolution = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      requirementBreakdown ?? null,
      designReference ?? null,
      defectNote ?? null,
      defectResolution ? JSON.stringify(defectResolution) : null,
      now,
      id,
    )
  })()

  return getWorkItemDeliveryContext(db, id, ownerUserId)
}

export function assertRequirementDeliveryContextReady(
  db: AppDatabase,
  id: string,
  ownerUserId?: string,
): void {
  const workItem = getWorkItem(db, id, ownerUserId)
  if (workItem.type !== 'requirement') return
  const issue = requirementDeliveryContextIssue({
    requirementBreakdown: workItem.requirementBreakdown,
    designReference: workItem.designReference,
  })
  if (issue) throw unprocessable(issue)
}

interface NormalizedWorkItem {
  type: WorkItemType
  title: string
  description: string
  priority: Priority
  repoId: string
  owner: string
  source: 'local' | 'feishu' | 'ruijie'
  externalId?: string
  designReference?: string
  requirementBreakdown?: string
}

function normalizeWorkItemInput(input: WorkItemInput, forcedSource?: 'feishu'): NormalizedWorkItem {
  const type = oneOf(input.type, '工作项类型', workItemTypes)
  const source =
    forcedSource ??
    (input.source === 'feishu' || input.source === 'ruijie' ? input.source : 'local')
  return {
    type,
    title: requiredText(input.title, '标题', { max: 300 }),
    description: requiredText(input.description, '描述', { max: 20_000 }),
    priority: oneOf(input.priority, '优先级', priorities),
    repoId: requiredText(input.repoId, '关联仓库', { max: 200 }),
    owner: requiredText(input.owner, '负责人', { max: 100 }),
    source,
    externalId: optionalText(input.externalId, '外部工作项编号', 200),
    designReference: optionalText(input.designReference, '设计稿或设计说明', 2_000),
    requirementBreakdown: optionalText(input.requirementBreakdown, '需求拆解', 20_000),
  }
}

function createInTransaction(
  db: AppDatabase,
  input: NormalizedWorkItem,
  now: string,
  ownerUserId?: string,
): WorkItem {
  const repo = db
    .prepare(
      ownerUserId === undefined
        ? 'SELECT branch, owner_user_id FROM repositories WHERE id = ?'
        : 'SELECT branch, owner_user_id FROM repositories WHERE id = ? AND owner_user_id = ?',
    )
    .get(...(ownerUserId === undefined ? [input.repoId] : [input.repoId, ownerUserId])) as
    | { branch: string; owner_user_id: string }
    | undefined
  if (!repo) throw notFound('关联仓库')
  const workItemOwner = defaultOwnerUserId(db, repo.owner_user_id || ownerUserId)

  const prefix = input.type === 'requirement' ? 'REQ' : 'BUG'
  const sequenceName = input.type === 'requirement' ? 'work_item_requirement' : 'work_item_defect'
  const initial = input.type === 'requirement' ? 1082 : 236
  const id = `${prefix}-${nextSequence(db, sequenceName, initial)}`
  db.prepare(
    `INSERT INTO work_items
      (id, owner_user_id, type, title, description, priority, status, repo_id, branch, owner, source,
       external_id, design_reference, requirement_breakdown, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, '待处理', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    workItemOwner,
    input.type,
    input.title,
    input.description,
    input.priority,
    input.repoId,
    repo.branch,
    input.owner,
    input.source,
    input.externalId ?? null,
    input.designReference ?? null,
    input.requirementBreakdown ?? null,
    now,
    now,
  )
  return getWorkItem(db, id)
}

export function createWorkItem(
  db: AppDatabase,
  rawInput: WorkItemInput,
  ownerUserId?: string,
): WorkItem {
  const input = normalizeWorkItemInput(rawInput)
  if (input.externalId) {
    const duplicate = db
      .prepare(
        ownerUserId === undefined
          ? 'SELECT id FROM work_items WHERE source = ? AND external_id = ?'
          : 'SELECT id FROM work_items WHERE owner_user_id = ? AND source = ? AND external_id = ?',
      )
      .get(
        ...(ownerUserId === undefined
          ? [input.source, input.externalId]
          : [ownerUserId, input.source, input.externalId]),
      ) as { id: string } | undefined
    if (duplicate) throw conflict(`外部工作项 ${input.externalId} 已导入`)
  }

  return db.transaction(() => createInTransaction(db, input, nowIso(), ownerUserId))()
}

export function importWorkItems(
  db: AppDatabase,
  rawInputs: unknown,
  ownerUserId?: string,
): { items: WorkItem[]; skipped: number } {
  if (!Array.isArray(rawInputs) || rawInputs.length === 0) {
    throw unprocessable('导入工作项不能为空')
  }
  if (rawInputs.length > 500) throw unprocessable('单次最多导入 500 条工作项')

  const inputs = rawInputs.map((input) => normalizeWorkItemInput(input as WorkItemInput, 'feishu'))
  const created: WorkItem[] = []
  let skipped = 0

  db.transaction(() => {
    for (const input of inputs) {
      if (input.externalId) {
        const duplicate = db
          .prepare(
            ownerUserId === undefined
              ? 'SELECT id FROM work_items WHERE source = ? AND external_id = ?'
              : 'SELECT id FROM work_items WHERE owner_user_id = ? AND source = ? AND external_id = ?',
          )
          .get(
            ...(ownerUserId === undefined
              ? ['feishu', input.externalId]
              : [ownerUserId, 'feishu', input.externalId]),
          ) as { id: string } | undefined
        if (duplicate) {
          skipped += 1
          continue
        }
      }
      created.push(createInTransaction(db, input, nowIso(), ownerUserId))
    }
  })()

  return { items: created, skipped }
}

type ExternalWorkItemSource = 'feishu' | 'ruijie'

interface SyncedExternalWorkItem {
  externalId: string
  type: WorkItemType
  title: string
  description: string
  priority: Priority
  owner: string
  participants?: string
  updatedAt: string
  status?: WorkItemStatus
  feishuStatus?: string
  projectLine?: string
}

function upsertExternalWorkItems(
  db: AppDatabase,
  repoId: string,
  items: SyncedExternalWorkItem[],
  source: ExternalWorkItemSource,
): WorkItemUpsertResult {
  const repository = db
    .prepare('SELECT branch, owner_user_id FROM repositories WHERE id = ?')
    .get(repoId) as { branch: string; owner_user_id: string } | undefined
  if (!repository) throw notFound('关联仓库')
  const ownerUserId = defaultOwnerUserId(db, repository.owner_user_id)

  const existingRows = db
    .prepare(
      `SELECT id, external_id, owner, participants FROM work_items
       WHERE owner_user_id = ? AND source = ? AND external_id IS NOT NULL`,
    )
    .all(ownerUserId, source) as Array<{
      id: string
      external_id: string
      owner: string
      participants: string | null
    }>
  const existingByIdentity = new Map(
    existingRows.map((row) => [externalIdentity(row.external_id), row]),
  )
  const updateExisting = db.prepare(
    `UPDATE work_items
     SET title = ?, description = ?, priority = ?, repo_id = ?, branch = ?, owner = ?,
         participants = COALESCE(?, participants),
         status = CASE
           WHEN ? = '已关闭' THEN '已关闭'
           WHEN status = '待处理' THEN ?
           ELSE status
         END,
         feishu_status = ?, project_line = ?, archived_at = NULL, updated_at = ?
     WHERE id = ?`,
  )
  const insertWorkItem = db.prepare(
    `INSERT INTO work_items
      (id, owner_user_id, type, title, description, priority, status, repo_id, branch, owner, participants,
       source, external_id, feishu_status, project_line, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )

  let created = 0
  let updated = 0
  for (const item of items) {
    const status = item.status ?? '待处理'
    const feishuStatus = item.feishuStatus ?? null
    const projectLine = item.projectLine ?? null
    const identity = externalIdentity(item.externalId)
    const existing = existingByIdentity.get(identity)
    if (existing) {
      const owner = preferReadableOwner(existing.owner, item.owner)
      const participants = item.participants === undefined
        ? existing.participants
        : mergeReadableParticipants(existing.participants, item.participants)
      updateExisting.run(
        item.title,
        item.description,
        item.priority,
        repoId,
        repository.branch,
        owner,
        participants,
        status,
        status,
        feishuStatus,
        projectLine,
        item.updatedAt,
        existing.id,
      )
      existing.owner = owner
      existing.participants = participants
      updated += 1
      continue
    }

    const prefix = item.type === 'requirement' ? 'REQ' : 'BUG'
    const sequenceName =
      item.type === 'requirement' ? 'work_item_requirement' : 'work_item_defect'
    const initial = item.type === 'requirement' ? 1082 : 236
    const id = `${prefix}-${nextSequence(db, sequenceName, initial)}`
    insertWorkItem.run(
      id,
      ownerUserId,
      item.type,
      item.title,
      item.description,
      item.priority,
      status,
      repoId,
      repository.branch,
      item.owner,
      item.participants ?? null,
      source,
      item.externalId,
      feishuStatus,
      projectLine,
      item.updatedAt,
      item.updatedAt,
    )
    existingByIdentity.set(identity, {
      id,
      external_id: item.externalId,
      owner: item.owner,
      participants: item.participants ?? null,
    })
    created += 1
  }

  return { created, updated }
}

export function upsertFeishuWorkItems(
  db: AppDatabase,
  repoId: string,
  items: SyncedFeishuWorkItem[],
): WorkItemUpsertResult {
  return upsertExternalWorkItems(db, repoId, items, 'feishu')
}

export function upsertRuijieWorkItems(
  db: AppDatabase,
  repoId: string,
  items: SyncedRuijieWorkItem[],
): WorkItemUpsertResult {
  return upsertExternalWorkItems(db, repoId, items, 'ruijie')
}

export function reconcileFeishuWorkItems(
  db: AppDatabase,
  activeExternalIds: string[],
  now = nowIso(),
  ownerUserId?: string,
  allowEmpty = false,
): FeishuReconcileResult {
  if (activeExternalIds.length === 0 && !allowEmpty) {
    throw unprocessable('完整同步未返回活动工作项，已跳过删除对账')
  }

  const activeIdentities = new Set(activeExternalIds.map(externalIdentity))
  const workItemRows = db
    .prepare(
      `SELECT id, external_id FROM work_items
       WHERE source = 'feishu' AND external_id IS NOT NULL AND external_id <> ''
         AND archived_at IS NULL${ownerUserId === undefined ? '' : ' AND owner_user_id = ?'}`,
    )
    .all(...(ownerUserId === undefined ? [] : [ownerUserId])) as Array<{
    id: string
    external_id: string
  }>
  const inboxRows = db
    .prepare(
      `SELECT external_id FROM feishu_inbox${
        ownerUserId === undefined ? '' : ' WHERE owner_user_id = ?'
      }`,
    )
    .all(...(ownerUserId === undefined ? [] : [ownerUserId])) as Array<{ external_id: string }>
  const archiveWorkItem = db.prepare(
    'UPDATE work_items SET archived_at = ? WHERE id = ? AND archived_at IS NULL',
  )
  const deleteInboxItem = db.prepare(
    'DELETE FROM feishu_inbox WHERE external_id = ? AND owner_user_id = ?',
  )

  let archived = 0
  let inboxRemoved = 0
  db.transaction(() => {
    for (const row of workItemRows) {
      if (activeIdentities.has(externalIdentity(row.external_id))) continue
      archived += archiveWorkItem.run(now, row.id).changes
    }
    for (const row of inboxRows) {
      if (activeIdentities.has(externalIdentity(row.external_id))) continue
      inboxRemoved += deleteInboxItem.run(row.external_id, ownerUserId ?? '').changes
    }
  })()

  return { archived, inboxRemoved }
}
