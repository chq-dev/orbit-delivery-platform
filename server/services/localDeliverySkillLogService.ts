import type {
  PipelineSkillLog,
  PipelineSkillLogStatus,
} from '../domain/types.js'

const MAX_SKILL_LOGS = 100
const SKILL_EVENT_PREFIX = 'ORBIT_SKILL_EVENT:'
const SKILL_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/
const SKILL_STATUSES = new Set<PipelineSkillLogStatus>([
  'success',
  'failed',
  'skipped',
  'unknown',
])

type SkillLogInput = Partial<Record<keyof PipelineSkillLog, unknown>>
type CommitOutcome = Extract<PipelineSkillLogStatus, 'success' | 'failed' | 'skipped'>

export interface CommitSkillOutcomeOptions {
  evidence?: string
  detail?: string
  startedAt?: string
  finishedAt?: string
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value
  return value.slice(0, maxLength)
}

function text(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? truncate(value.trim(), maxLength) : ''
}

function optionalText(value: unknown, maxLength: number): string | undefined {
  const normalized = text(value, maxLength)
  return normalized || undefined
}

function normalizeStatus(value: unknown): PipelineSkillLogStatus | undefined {
  return typeof value === 'string' && SKILL_STATUSES.has(value as PipelineSkillLogStatus)
    ? (value as PipelineSkillLogStatus)
    : undefined
}

function normalizeSkillLog(
  value: unknown,
  index: number,
  options: { allowMissingStatus?: boolean } = {},
): PipelineSkillLog {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`第 ${index + 1} 条 Skill 执行日志格式不正确`)
  }
  const record = value as SkillLogInput
  const skillKey = text(record.skillKey, 100)
  if (!skillKey || !SKILL_KEY_PATTERN.test(skillKey)) {
    throw new Error(`第 ${index + 1} 条 Skill 执行的 skillKey 格式不正确`)
  }
  const skillName = optionalText(record.skillName, 120) ?? skillKey
  const stage = optionalText(record.stage, 120) ?? skillName
  const status = normalizeStatus(record.status) ?? (options.allowMissingStatus ? 'unknown' : undefined)
  if (!status) {
    throw new Error(`第 ${index + 1} 条 Skill 执行日志状态不正确`)
  }
  const evidence = optionalText(record.evidence, 1_000)
  return {
    skillKey,
    skillName,
    stage,
    status: status === 'success' && !evidence ? 'unknown' : status,
    ...(optionalText(record.detail, 1_000) ? { detail: optionalText(record.detail, 1_000) } : {}),
    ...(evidence ? { evidence } : {}),
    ...(optionalText(record.startedAt, 64) ? { startedAt: optionalText(record.startedAt, 64) } : {}),
    ...(optionalText(record.finishedAt, 64)
      ? { finishedAt: optionalText(record.finishedAt, 64) }
      : {}),
  }
}

export function normalizeSkillLogs(value: unknown): PipelineSkillLog[] {
  if (!Array.isArray(value)) throw new Error('Skill 执行日志必须是数组')
  if (value.length > MAX_SKILL_LOGS) {
    throw new Error(`Skill 执行日志最多 ${MAX_SKILL_LOGS} 条`)
  }
  return value.map((entry, index) => normalizeSkillLog(entry, index))
}

function mergeOne(current: PipelineSkillLog, incoming: PipelineSkillLog): PipelineSkillLog {
  const status =
    current.status === 'failed'
      ? 'failed'
      : incoming.status === 'failed'
        ? 'failed'
        : incoming.status === 'unknown' && current.status !== 'unknown'
          ? current.status
          : incoming.status
  const evidence = incoming.evidence ?? current.evidence
  const merged: PipelineSkillLog = {
    skillKey: current.skillKey,
    skillName: incoming.skillName !== incoming.skillKey
      ? incoming.skillName
      : current.skillName,
    stage: incoming.stage !== incoming.skillName ? incoming.stage : current.stage,
    status,
  }
  const detail = incoming.detail ?? current.detail
  const startedAt = incoming.startedAt ?? current.startedAt
  const finishedAt = incoming.finishedAt ?? current.finishedAt
  if (detail) merged.detail = detail
  if (evidence) merged.evidence = evidence
  if (startedAt) merged.startedAt = startedAt
  if (finishedAt) merged.finishedAt = finishedAt
  if (merged.status === 'success' && !merged.evidence) merged.status = 'unknown'
  return merged
}

function mergeNormalizedSkillLogs(arrays: readonly PipelineSkillLog[][]): PipelineSkillLog[] {
  const order: string[] = []
  const byKey = new Map<string, PipelineSkillLog>()
  for (const logs of arrays) {
    for (const log of logs) {
      const existing = byKey.get(log.skillKey)
      if (existing) {
        byKey.set(log.skillKey, mergeOne(existing, log))
      } else {
        byKey.set(log.skillKey, { ...log })
        order.push(log.skillKey)
        if (order.length >= MAX_SKILL_LOGS) break
      }
    }
    if (order.length >= MAX_SKILL_LOGS) break
  }
  return order.map((key) => byKey.get(key)!).filter(Boolean)
}

export function mergeSkillLogs(...logSets: Array<readonly PipelineSkillLog[] | undefined>): PipelineSkillLog[] {
  const normalized = logSets.map((logs) =>
    (logs ?? []).slice(0, MAX_SKILL_LOGS).map((log, index) =>
      normalizeSkillLog(log as unknown as SkillLogInput, index, { allowMissingStatus: true }),
    ),
  )
  return mergeNormalizedSkillLogs(normalized)
}

export function appendSkillLogs(
  current: readonly PipelineSkillLog[] | undefined,
  incoming: readonly PipelineSkillLog[] | undefined,
): PipelineSkillLog[] {
  return mergeSkillLogs(current, incoming)
}

interface ParsedSkillEvent {
  phase: 'start' | 'finish'
  skillKey: string
  skillName?: string
  stage?: string
  status?: PipelineSkillLogStatus
  detail?: string
  evidence?: string
  startedAt?: string
  finishedAt?: string
}

interface ExtractedSkillPayload {
  raw: string
  escaped: boolean
  endIndex: number
}

const MAX_SCANNED_SKILL_EVENTS = MAX_SKILL_LOGS * 10

function decodedJsonEscape(
  raw: string,
  index: number,
): { value: string; nextIndex: number } | undefined {
  if (raw[index] !== '\\') return { value: raw[index], nextIndex: index + 1 }
  const escape = raw[index + 1]
  if (!escape) return undefined
  const simpleEscapes: Record<string, string> = {
    '"': '"',
    '\\': '\\',
    '/': '/',
    b: '\b',
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
  }
  if (escape in simpleEscapes) {
    return { value: simpleEscapes[escape], nextIndex: index + 2 }
  }
  if (escape === 'u') {
    const hex = raw.slice(index + 2, index + 6)
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined
    return { value: String.fromCharCode(Number.parseInt(hex, 16)), nextIndex: index + 6 }
  }
  return undefined
}

function extractSkillPayload(text: string, start: number): ExtractedSkillPayload | undefined {
  let objectStart = start
  while (objectStart < text.length && /\s/.test(text[objectStart])) objectStart += 1
  if (text[objectStart] !== '{') return undefined

  let firstKeyStart = objectStart + 1
  while (firstKeyStart < text.length && /\s/.test(text[firstKeyStart])) firstKeyStart += 1
  const escaped = text[firstKeyStart] === '\\' && text[firstKeyStart + 1] === '"'
  let depth = 0
  let inString = false
  let stringEscaped = false
  let index = objectStart

  while (index < text.length) {
    let value: string
    let nextIndex: number
    if (escaped) {
      const decoded = decodedJsonEscape(text, index)
      if (!decoded) return undefined
      value = decoded.value
      nextIndex = decoded.nextIndex
    } else {
      value = text[index]
      nextIndex = index + 1
    }

    if (inString) {
      if (stringEscaped) {
        stringEscaped = false
      } else if (value === '\\') {
        stringEscaped = true
      } else if (value === '"') {
        inString = false
      }
    } else if (value === '"') {
      inString = true
    } else if (value === '{') {
      depth += 1
    } else if (value === '}') {
      depth -= 1
      if (depth === 0) {
        return {
          raw: text.slice(objectStart, nextIndex),
          escaped,
          endIndex: nextIndex,
        }
      }
    }
    index = nextIndex
  }
  return undefined
}

function parseExtractedPayload(extracted: ExtractedSkillPayload): unknown {
  let text = extracted.raw
  if (extracted.escaped) {
    try {
      text = JSON.parse(
        `"${extracted.raw.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`,
      ) as string
    } catch {
      return undefined
    }
  }
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function parseSkillEventPayload(payload: unknown): ParsedSkillEvent | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined
  const record = payload as Record<string, unknown>
  const phase = record.phase === 'start' || record.phase === 'finish' ? record.phase : undefined
  const skillKey = text(record.skillKey, 100)
  if (!phase || !skillKey || !SKILL_KEY_PATTERN.test(skillKey)) return undefined
  const status = phase === 'finish' ? normalizeStatus(record.status) : undefined
  if (phase === 'finish' && !status) return undefined
  return {
    phase,
    skillKey,
    ...(optionalText(record.skillName, 120) ? { skillName: optionalText(record.skillName, 120) } : {}),
    ...(optionalText(record.stage, 120) ? { stage: optionalText(record.stage, 120) } : {}),
    ...(status ? { status } : {}),
    ...(optionalText(record.detail, 1_000) ? { detail: optionalText(record.detail, 1_000) } : {}),
    ...(optionalText(record.evidence, 1_000) ? { evidence: optionalText(record.evidence, 1_000) } : {}),
    ...(optionalText(record.startedAt, 64) ? { startedAt: optionalText(record.startedAt, 64) } : {}),
    ...(optionalText(record.finishedAt, 64) ? { finishedAt: optionalText(record.finishedAt, 64) } : {}),
  }
}

function scanSkillEvents(text: string): ParsedSkillEvent[] {
  const events: ParsedSkillEvent[] = []
  let cursor = 0
  while (cursor < text.length && events.length < MAX_SCANNED_SKILL_EVENTS) {
    const markerIndex = text.indexOf(SKILL_EVENT_PREFIX, cursor)
    if (markerIndex < 0) break
    const payloadStart = markerIndex + SKILL_EVENT_PREFIX.length
    const extracted = extractSkillPayload(text, payloadStart)
    if (!extracted) {
      cursor = payloadStart
      continue
    }
    const event = parseSkillEventPayload(parseExtractedPayload(extracted))
    if (event) events.push(event)
    cursor = extracted.endIndex
  }
  return events
}

function collectNestedStrings(value: unknown, output: string[], depth = 0): void {
  if (depth > 30 || output.length >= MAX_SCANNED_SKILL_EVENTS) return
  if (typeof value === 'string') {
    output.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectNestedStrings(entry, output, depth + 1)
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const entry of Object.values(value)) collectNestedStrings(entry, output, depth + 1)
  }
}

function parseJsonDocuments(text: string): unknown[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    try {
      return [JSON.parse(trimmed)]
    } catch {
      // JSONL is handled line by line below.
    }
  }
  const documents: unknown[] = []
  for (const line of text.split(/\r?\n/)) {
    const candidate = line.trim()
    if (!candidate.startsWith('{') && !candidate.startsWith('[') && !candidate.startsWith('"')) {
      continue
    }
    try {
      documents.push(JSON.parse(candidate))
    } catch {
      // Ordinary diagnostic lines are expected around JSONL records.
    }
  }
  return documents
}

function skillLogFromEvent(event: ParsedSkillEvent): PipelineSkillLog {
  const evidence = event.evidence
  const status = event.status ?? 'unknown'
  const log: PipelineSkillLog = {
    skillKey: event.skillKey,
    skillName: event.skillName ?? event.skillKey,
    stage: event.stage ?? event.skillName ?? event.skillKey,
    status: status === 'success' && !evidence ? 'unknown' : status,
  }
  if (event.detail) log.detail = event.detail
  if (evidence) log.evidence = evidence
  if (event.startedAt) log.startedAt = event.startedAt
  if (event.finishedAt) log.finishedAt = event.finishedAt
  return log
}

export function parseOrbitSkillEvents(
  ...outputs: Array<string | null | undefined>
): PipelineSkillLog[] {
  const logs: PipelineSkillLog[] = []
  const seenEvents = new Set<string>()
  let scannedEvents = 0

  const consumeText = (text: string): void => {
    if (scannedEvents >= MAX_SCANNED_SKILL_EVENTS) return
    for (const event of scanSkillEvents(text)) {
      if (scannedEvents >= MAX_SCANNED_SKILL_EVENTS) break
      const signature = JSON.stringify(event)
      if (seenEvents.has(signature)) continue
      seenEvents.add(signature)
      scannedEvents += 1
      logs.push(skillLogFromEvent(event))
    }
  }

  for (const output of outputs) {
    if (!output) continue
    consumeText(output)
    const nestedStrings: string[] = []
    for (const document of parseJsonDocuments(output)) {
      collectNestedStrings(document, nestedStrings)
    }
    for (const nested of nestedStrings) consumeText(nested)
    if (scannedEvents >= MAX_SCANNED_SKILL_EVENTS) break
  }
  return mergeNormalizedSkillLogs([logs])
}

export function applyCommitSkillOutcome(
  logs: readonly PipelineSkillLog[] | undefined,
  outcome: CommitOutcome,
  options: CommitSkillOutcomeOptions = {},
): PipelineSkillLog[] {
  const now = new Date().toISOString()
  const normalized = mergeSkillLogs(logs)
  const existing = normalized.find((log) => log.skillKey === 'aicr-commit')
  const evidence = optionalText(options.evidence, 1_000)
  const detail = optionalText(options.detail, 1_000)
  const next: PipelineSkillLog = {
    skillKey: 'aicr-commit',
    skillName: existing?.skillName && existing.skillName !== 'aicr-commit'
      ? existing.skillName
      : 'AICR 提交审查',
    stage: existing?.stage && existing.stage !== existing.skillName
      ? existing.stage
      : '提交推送',
    status: outcome === 'success' && !evidence ? 'unknown' : outcome,
  }
  if (detail ?? existing?.detail) next.detail = detail ?? existing?.detail
  if (evidence ?? existing?.evidence) next.evidence = evidence ?? existing?.evidence
  if (existing?.startedAt) next.startedAt = existing.startedAt
  if (existing?.finishedAt) next.finishedAt = existing.finishedAt
  if (outcome === 'skipped') {
    if (!next.startedAt) next.startedAt = options.startedAt ?? now
    next.finishedAt = options.finishedAt ?? now
  } else {
    if (options.startedAt ?? existing?.startedAt) next.startedAt = options.startedAt ?? existing?.startedAt
    if (options.finishedAt ?? now) next.finishedAt = options.finishedAt ?? now
  }
  const existingIndex = normalized.findIndex((log) => log.skillKey === 'aicr-commit')
  if (existingIndex >= 0) normalized[existingIndex] = next
  else normalized.push(next)
  return normalized.slice(0, MAX_SKILL_LOGS)
}
