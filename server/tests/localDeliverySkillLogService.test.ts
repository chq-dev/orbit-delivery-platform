import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyCommitSkillOutcome,
  mergeSkillLogs,
  normalizeSkillLogs,
  parseOrbitSkillEvents,
} from '../services/localDeliverySkillLogService.js'

test('解析普通日志中夹杂的 Skill 起止事件并合并为一条执行记录', () => {
  const startedAt = '2026-12-23T10:00:00.000Z'
  const finishedAt = '2026-12-23T10:01:05.500Z'
  const output = [
    '普通诊断输出',
    `ORBIT_SKILL_EVENT:${JSON.stringify({
      phase: 'start',
      skillKey: 'aicr-workflow',
      skillName: 'AICR 审查',
      stage: '独立审查',
      startedAt,
    })}`,
    '中间仍有普通日志',
    `ORBIT_SKILL_EVENT:${JSON.stringify({
      phase: 'finish',
      skillKey: 'aicr-workflow',
      skillName: 'AICR 审查',
      stage: '独立审查',
      status: 'success',
      detail: '审查通过',
      evidence: 'delivery-artifacts/REQ-1/review.md',
      finishedAt,
    })}`,
  ].join('\n')

  assert.deepEqual(parseOrbitSkillEvents(output), [
    {
      skillKey: 'aicr-workflow',
      skillName: 'AICR 审查',
      stage: '独立审查',
      status: 'success',
      detail: '审查通过',
      evidence: 'delivery-artifacts/REQ-1/review.md',
      startedAt,
      finishedAt,
    },
  ])
})

test('解析 JSONL 中嵌套且经过 JSON 转义的 Skill 事件', () => {
  const start = {
    phase: 'start',
    skillKey: 'tech-design',
    skillName: '技术设计',
    stage: '设计',
  }
  const finish = {
    phase: 'finish',
    skillKey: 'tech-design',
    skillName: '技术设计',
    stage: '设计',
    status: 'success',
    evidence: 'delivery-artifacts/REQ-2/design-report.md',
  }
  const output = [start, finish]
    .map((event) =>
      JSON.stringify({
        type: 'item.completed',
        item: {
          text: `交付说明\nORBIT_SKILL_EVENT:${JSON.stringify(event)}\n`,
        },
      }),
    )
    .join('\n')

  const logs = parseOrbitSkillEvents(output)
  assert.equal(logs.length, 1)
  assert.equal(logs[0].skillKey, 'tech-design')
  assert.equal(logs[0].skillName, '技术设计')
  assert.equal(logs[0].status, 'success')
  assert.equal(logs[0].evidence, 'delivery-artifacts/REQ-2/design-report.md')
})

test('成功事件缺少证据时降级为待确认，失败结果不会被后续未知覆盖', () => {
  const logs = parseOrbitSkillEvents(
    `ORBIT_SKILL_EVENT:${JSON.stringify({
      phase: 'finish',
      skillKey: 'unit-test',
      status: 'success',
      detail: '口头声称通过',
    })}`,
  )
  assert.equal(logs[0].status, 'unknown')

  const merged = mergeSkillLogs(
    [
      {
        skillKey: 'e2e-test',
        skillName: '端到端验证',
        stage: '验证',
        status: 'failed',
        detail: '3 个用例失败',
        evidence: 'delivery-artifacts/REQ-3/test-report.md',
      },
    ],
    [
      {
        skillKey: 'e2e-test',
        skillName: '端到端验证',
        stage: '验证',
        status: 'unknown',
      },
    ],
  )
  assert.equal(merged.length, 1)
  assert.equal(merged[0].status, 'failed')
  assert.equal(merged[0].detail, '3 个用例失败')
  assert.equal(merged[0].evidence, 'delivery-artifacts/REQ-3/test-report.md')
})

test('提交 Skill 自动记录成功、失败和跳过结果，成功缺少证据时降级', () => {
  const success = applyCommitSkillOutcome(undefined, 'success', {
    evidence: 'commit abcdef1234567890',
    detail: '已创建并推送提交',
  })
  assert.equal(success[0].skillKey, 'aicr-commit')
  assert.equal(success[0].skillName, 'AICR 提交审查')
  assert.equal(success[0].status, 'success')
  assert.equal(success[0].evidence, 'commit abcdef1234567890')

  const unknown = applyCommitSkillOutcome(undefined, 'success')
  assert.equal(unknown[0].status, 'unknown')

  const failed = applyCommitSkillOutcome([], 'failed', { detail: '退出码 1' })
  assert.equal(failed[0].status, 'failed')
  assert.equal(failed[0].detail, '退出码 1')
  assert.ok(failed[0].finishedAt)

  const skipped = applyCommitSkillOutcome([], 'skipped', { detail: '按参数跳过' })
  assert.equal(skipped[0].status, 'skipped')
  assert.ok(skipped[0].startedAt)
  assert.ok(skipped[0].finishedAt)
})

test('Skill 执行日志校验 skillKey、状态、数组与数量上限', () => {
  assert.deepEqual(
    normalizeSkillLogs([
      {
        skillKey: 'unit-test',
        status: 'success',
        evidence: 'test-report.md',
      },
    ]),
    [
      {
        skillKey: 'unit-test',
        skillName: 'unit-test',
        stage: 'unit-test',
        status: 'success',
        evidence: 'test-report.md',
      },
    ],
  )
  assert.throws(
    () => normalizeSkillLogs([{ skillKey: 'bad key!', status: 'success' }]),
    /skillKey 格式不正确/,
  )
  assert.throws(
    () => normalizeSkillLogs([{ skillKey: 'unit-test', status: 'done' }]),
    /状态不正确/,
  )
  assert.throws(() => normalizeSkillLogs('invalid'), /必须是数组/)
  assert.throws(
    () =>
      normalizeSkillLogs(
        Array.from({ length: 101 }, (_, index) => ({
          skillKey: `skill-${index}`,
          status: 'skipped',
        })),
      ),
    /最多 100 条/,
  )
})
