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
