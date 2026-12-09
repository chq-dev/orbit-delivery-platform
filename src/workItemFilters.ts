import type { WorkItem, WorkItemStatus, WorkItemType } from './types'

export type WorkItemTypeFilter = 'all' | WorkItemType
export type WorkItemStatusFilter = 'all' | WorkItemStatus

export interface WorkItemFilters {
  type: WorkItemTypeFilter
  platformStatus: WorkItemStatusFilter
  feishuStatus: string
  projectLine: string
  relatedPerson: string
  search: string
}

export interface LinkedFeishuUser {
  userKey?: string
  name?: string
  email?: string
}

export function splitWorkItemValues(value?: string): string[] {
  if (!value) return []
  return [...new Set(value.split(/[,，]/).map((entry) => entry.trim()).filter(Boolean))]
}

export function relatedWorkItemPeople(item: WorkItem): string[] {
  return [
    ...new Set([
      ...splitWorkItemValues(item.participants),
      ...splitWorkItemValues(item.owner),
    ]),
  ]
}

export function workItemBelongsToFeishuUser(
  item: WorkItem,
  user?: LinkedFeishuUser,
): boolean {
  if (item.source !== 'feishu') return true
  if (!user) return false
  const identities = [user.userKey, user.name, user.email]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value))
  if (identities.length === 0) return false
  return relatedWorkItemPeople(item).some((person) => identities.includes(person))
}

export function filterWorkItemsForFeishuUser(
  items: WorkItem[],
  user?: LinkedFeishuUser,
): WorkItem[] {
  return items.filter((item) => workItemBelongsToFeishuUser(item, user))
}

export function collectWorkItemFilterValues(
  items: WorkItem[],
  field: 'feishuStatus' | 'projectLine' | 'relatedPerson',
): string[] {
  const values = new Set<string>()
  for (const item of items) {
    if (field === 'feishuStatus') {
      if (item.feishuStatus?.trim()) values.add(item.feishuStatus.trim())
      continue
    }
    if (field === 'relatedPerson') {
      for (const person of relatedWorkItemPeople(item)) values.add(person)
      continue
    }
    for (const value of splitWorkItemValues(item.projectLine)) values.add(value)
  }
  return [...values].sort((left, right) => left.localeCompare(right, 'zh-CN'))
}

export function filterWorkItems(items: WorkItem[], filters: WorkItemFilters): WorkItem[] {
  const search = filters.search.trim().toLocaleLowerCase('zh-CN')
  return items.filter((item) => {
    if (filters.type !== 'all' && item.type !== filters.type) return false
    if (filters.platformStatus !== 'all' && item.status !== filters.platformStatus) return false
    if (filters.feishuStatus && item.feishuStatus !== filters.feishuStatus) return false
    if (filters.projectLine && !splitWorkItemValues(item.projectLine).includes(filters.projectLine)) {
      return false
    }
    if (
      filters.relatedPerson &&
      !relatedWorkItemPeople(item).includes(filters.relatedPerson)
    ) {
      return false
    }
    if (!search) return true
    return [
      item.id,
      item.title,
      item.owner,
      item.participants,
      item.branch,
      item.externalId,
      item.feishuStatus,
      item.projectLine,
    ]
      .filter(Boolean)
      .join(' ')
      .toLocaleLowerCase('zh-CN')
      .includes(search)
  })
}

export function hasActiveWorkItemFilters(filters: WorkItemFilters): boolean {
  return (
    filters.type !== 'all' ||
    filters.platformStatus !== 'all' ||
    Boolean(
      filters.feishuStatus ||
        filters.projectLine ||
        filters.relatedPerson ||
        filters.search.trim(),
    )
  )
}
