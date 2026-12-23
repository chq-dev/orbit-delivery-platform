const PERSON_NAME_KEYS = [
  'name_cn',
  'name_en',
  'display_name',
  'name',
  'email',
  'user_key',
  'key',
] as const

const PERSON_CONTAINER_KEYS = [
  'user_value_list',
  'owners',
  'users',
  'members',
  'participants',
  'user_keys',
  'user_key_list',
] as const

const NUMERIC_USER_KEY_PATTERN = /^\d{8,}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

function pushPersonTokens(value: string, seen: Set<string>, output: string[]): void {
  for (const token of value.split(/[,，]/)) {
    const text = token.trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    output.push(text)
  }
}

function appendPersonRecord(
  record: Record<string, unknown>,
  seen: Set<string>,
  output: string[],
): boolean {
  for (const key of PERSON_NAME_KEYS) {
    const text = nonEmptyText(record[key])
    if (!text) continue
    pushPersonTokens(text, seen, output)
    return true
  }
  return false
}

function collectPeople(value: unknown, seen: Set<string>, output: string[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectPeople(entry, seen, output)
    return
  }
  const scalar = nonEmptyText(value)
  if (scalar) {
    pushPersonTokens(scalar, seen, output)
    return
  }
  if (!isRecord(value)) return

  const before = output.length
  for (const containerKey of PERSON_CONTAINER_KEYS) {
    if (containerKey in value) collectPeople(value[containerKey], seen, output)
  }
  if (output.length > before) return

  for (const wrapperKey of ['field_value', 'value'] as const) {
    if (!(wrapperKey in value)) continue
    const wrapped = value[wrapperKey]
    if (wrapped !== undefined && wrapped !== null) {
      collectPeople(wrapped, seen, output)
      if (output.length > before) return
    }
  }

  appendPersonRecord(value, seen, output)
}

/**
 * 将飞书/Meegle 的人员结构或逗号分隔姓名转换为稳定、去重的展示文本。
 * 空字符串不会阻断姓名优先级回退；外层包装器的 name 不会覆盖其 value 中的人员。
 */
export function personDisplayText(value: unknown): string {
  const seen = new Set<string>()
  const output: string[] = []
  collectPeople(value, seen, output)
  return output.join(',')
}

export function hasPersonStructure(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasPersonStructure)
  if (!isRecord(value)) return false
  if (PERSON_CONTAINER_KEYS.some((key) => key in value)) return true
  for (const key of ['field_value', 'value'] as const) {
    if (key in value && hasPersonStructure(value[key])) return true
  }
  return PERSON_NAME_KEYS.some((key) => nonEmptyText(value[key]).length > 0)
}

export function mergePersonDisplayText(...values: string[]): string {
  const seen = new Set<string>()
  const output: string[] = []
  for (const value of values) pushPersonTokens(value, seen, output)
  return output.join(',')
}

export function isNumericPersonKey(value: string): boolean {
  return NUMERIC_USER_KEY_PATTERN.test(value.trim())
}

function splitPersonTokens(value: string | null | undefined): string[] {
  if (!value) return []
  return value
    .split(/[,，]/)
    .map((token) => token.trim())
    .filter(Boolean)
}

function readablePersonTokens(value: string | null | undefined): string[] {
  const seen = new Set<string>()
  const output: string[] = []
  for (const token of splitPersonTokens(value)) {
    if (isNumericPersonKey(token) || seen.has(token)) continue
    seen.add(token)
    output.push(token)
  }
  return output
}

export function hasReadablePersonDisplay(value: string | null | undefined): boolean {
  return readablePersonTokens(value).length > 0
}

/**
 * 负责人字段以最新可读姓名为准；同步链路未解析出姓名时，不能用纯数字编号
 * 覆盖数据库中已有的姓名。
 */
export function preferReadableOwner(
  existing: string | null | undefined,
  incoming: string | null | undefined,
): string {
  const next = incoming?.trim() ?? ''
  const previous = existing?.trim() ?? ''
  if (!next) return previous
  const nextTokens = splitPersonTokens(next)
  if (!nextTokens.some(isNumericPersonKey)) return next

  const previousReadable = readablePersonTokens(previous)
  if (previousReadable.length === 0) return next
  const nextReadable = readablePersonTokens(next)
  return nextReadable.length > 0
    ? mergePersonDisplayText(previousReadable.join(','), nextReadable.join(','))
    : previousReadable.join(',')
}

/**
 * 参与人允许被完整的新姓名列表更新；但如果入站列表仍含未解析编号，
 * 则保留原有可读姓名，并合并本次已解析出的新姓名。
 */
export function mergeReadableParticipants(
  existing: string | null | undefined,
  incoming: string | null | undefined,
): string {
  const next = incoming?.trim() ?? ''
  const previous = existing?.trim() ?? ''
  if (!next) return previous

  const nextTokens = splitPersonTokens(next)
  if (!nextTokens.some(isNumericPersonKey)) return next

  const previousReadable = readablePersonTokens(previous)
  if (previousReadable.length === 0) return next

  const nextReadable = readablePersonTokens(next)
  if (nextReadable.length === 0) return previousReadable.join(',')
  return mergePersonDisplayText(previousReadable.join(','), nextReadable.join(','))
}
