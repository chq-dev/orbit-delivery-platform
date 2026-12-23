import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildMeegleResolutionFields,
  resolveMeegleDefect,
} from '../services/meegleResolutionService.js'

const metadata = {
  list: [
    {
      field_key: 'field_880d7e',
      field_name: '是否遗留BUG',
      field_type: 'select',
      option: [
        { option_id: 'legacy-yes', option_name: '是' },
        { option_id: 'legacy-no', option_name: '否' },
      ],
    },
    {
      field_key: 'field_e34974',
      field_name: '是否修订引入',
      field_type: 'select',
      option: [
        { option_id: 'introduced-yes', option_name: '是' },
        { option_id: 'introduced-no', option_name: '否' },
      ],
    },
    { field_key: 'field_953b68', field_name: '解决方案' },
    { field_key: 'field_462c75', field_name: '根因分析' },
    { field_key: 'field_b70e69', field_name: '影响面分析' },
  ],
}

const resolution = {
  legacyBug: false,
  introduced: false,
  solution: '修复样式层级',
  rootCause: '层级关系错误',
  impact: '影响问题日志列表',
}

function closedTransitions(state: string) {
  if (state === 'OPEN') {
    return {
      state_key: 'OPEN',
      state_name: '新',
      transition: [
        { id: 123456, state_key: 'RESOLVED', state_name: '已解决' },
      ],
    }
  }
  if (state === 'RESOLVED') {
    return {
      state_key: 'RESOLVED',
      state_name: '已解决',
      transition: [
        {
          id: 123457,
          state_key: 'CLOSED',
          state_name: '已关闭',
          confirm_form: [
            { key: 'field_7999fc', name: '是否修订引入（测试判断）' },
            { key: 'field_e34974', name: '是否修订引入' },
            { key: 'field_e650fd', name: '结果截图' },
          ],
        },
      ],
    }
  }
  return { state_key: 'CLOSED', state_name: '已关闭', transition: [] }
}

test('Meegle 解决信息按字段名解析选项 ID 并生成五个字段', () => {
  assert.deepEqual(
    buildMeegleResolutionFields(metadata, {
      legacyBug: false,
      introduced: true,
      solution: '修复状态同步',
      rootCause: '遗漏断线重连分支',
      impact: '影响 AP 漫游',
    }),
    [
      { field_key: 'field_880d7e', field_value: 'legacy-no' },
      { field_key: 'field_e34974', field_value: 'introduced-yes' },
      { field_key: 'field_953b68', field_value: '修复状态同步' },
      { field_key: 'field_462c75', field_value: '遗漏断线重连分支' },
      { field_key: 'field_b70e69', field_value: '影响 AP 漫游' },
    ],
  )
})

test('Meegle 外部授权模式依次流转到已解决和已关闭并补齐关闭确认字段', () => {
  const calls: string[][] = []
  let state = 'OPEN'
  const result = resolveMeegleDefect(
    'rjcloud:issue:9001',
    resolution,
    (args) => {
      calls.push(args)
      if (args[0] === 'workflow' && args[1] === 'list-state-transitions') {
        return closedTransitions(state)
      }
      if (args[0] === 'workitem' && args[1] === 'meta-fields') return metadata
      if (args[0] === 'workitem' && args[1] === 'update') return { data: {} }
      if (args[0] === 'workitem' && args[1] === 'get') {
        return { work_item_fields: [{ key: 'field_7999fc', value: '' }] }
      }
      if (args[0] === 'workflow' && args[1] === 'transition-state') {
        const transitionId = args[args.indexOf('--transition-id') + 1]
        state = transitionId === '123456' ? 'RESOLVED' : 'CLOSED'
        return { data: { transition_id: transitionId } }
      }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    },
  )

  assert.equal(result.stateKey, 'CLOSED')
  assert.equal(result.stateName, '已关闭')
  assert.equal(result.alreadyResolved, false)
  assert.equal(result.alreadyClosed, false)
  assert.equal(result.resolutionTransitionId, '123456')
  assert.equal(result.closeTransitionId, '123457')
  assert.equal(result.transitionId, '123457')
  assert.deepEqual(result.transitionIds, ['123456', '123457'])

  const updateIndexes = calls
    .map((args, index) => (args[0] === 'workitem' && args[1] === 'update' ? index : -1))
    .filter((index) => index >= 0)
  const transitionIndexes = calls
    .map((args, index) => (args[0] === 'workflow' && args[1] === 'transition-state' ? index : -1))
    .filter((index) => index >= 0)
  assert.equal(updateIndexes.length, 2)
  assert.equal(transitionIndexes.length, 2)
  assert.ok(updateIndexes[0] < transitionIndexes[0])
  assert.ok(transitionIndexes[0] < updateIndexes[1])
  assert.ok(updateIndexes[1] < transitionIndexes[1])

  const firstFields = JSON.parse(
    calls[updateIndexes[0]][calls[updateIndexes[0]].indexOf('--fields') + 1],
  ) as Array<{ field_key: string; field_value: unknown }>
  assert.equal(firstFields.length, 5)
  assert.deepEqual(firstFields[0], { field_key: 'field_880d7e', field_value: 'legacy-no' })
  const closeFields = JSON.parse(
    calls[updateIndexes[1]][calls[updateIndexes[1]].indexOf('--fields') + 1],
  ) as Array<{ field_key: string; field_value: unknown }>
  assert.deepEqual(closeFields, [
    { field_key: 'field_7999fc', field_value: 'a6_qt0367' },
  ])
  assert.equal(calls[transitionIndexes[0]].includes('--params'), false)
  assert.equal(calls[transitionIndexes[0]].includes('--fields'), false)
})

test('Meegle 外部授权模式已解决时保留现有测试判断并流转到已关闭', () => {
  const calls: string[][] = []
  let state = 'RESOLVED'
  const result = resolveMeegleDefect(
    'rjcloud:issue:9001',
    resolution,
    (args) => {
      calls.push(args)
      if (args[0] === 'workflow' && args[1] === 'list-state-transitions') {
        return closedTransitions(state)
      }
      if (args[0] === 'workitem' && args[1] === 'meta-fields') return metadata
      if (args[0] === 'workitem' && args[1] === 'update') return { data: {} }
      if (args[0] === 'workitem' && args[1] === 'get') {
        return {
          work_item_fields: [
            { key: 'field_7999fc', value: { label: '是', value: '9p3qi9dre' } },
          ],
        }
      }
      if (args[0] === 'workflow' && args[1] === 'transition-state') {
        state = 'CLOSED'
        return { data: {} }
      }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    },
  )

  assert.equal(result.stateKey, 'CLOSED')
  assert.equal(result.alreadyResolved, true)
  assert.equal(result.alreadyClosed, false)
  assert.equal(result.closeTransitionId, '123457')
  assert.deepEqual(result.transitionIds, ['123457'])
  const updates = calls.filter((args) => args[0] === 'workitem' && args[1] === 'update')
  assert.equal(updates.length, 1)
  assert.equal(calls.some((args) => args[0] === 'workitem' && args[1] === 'get'), true)
})

test('Meegle 外部授权模式已关闭时补写解决信息并幂等返回', () => {
  const calls: string[][] = []
  const result = resolveMeegleDefect(
    'rjcloud:issue:9001',
    resolution,
    (args) => {
      calls.push(args)
      if (args[0] === 'workflow' && args[1] === 'list-state-transitions') {
        return { state_key: 'CLOSED', state_name: '已关闭', transition: [] }
      }
      if (args[0] === 'workitem' && args[1] === 'meta-fields') return metadata
      if (args[0] === 'workitem' && args[1] === 'update') return { data: {} }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    },
  )

  assert.equal(result.alreadyClosed, true)
  assert.equal(result.alreadyResolved, true)
  assert.equal(result.fieldsUpdated, true)
  assert.equal(result.stateKey, 'CLOSED')
  assert.equal(calls.filter((args) => args[0] === 'workitem' && args[1] === 'update').length, 1)
  assert.equal(calls.some((args) => args[1] === 'transition-state'), false)
})

test('Meegle 工作流缺少已关闭流转时明确失败', () => {
  let state = 'OPEN'
  assert.throws(
    () => resolveMeegleDefect(
      'rjcloud:issue:9001',
      resolution,
      (args) => {
        if (args[0] === 'workflow' && args[1] === 'list-state-transitions') {
          if (state === 'OPEN') return closedTransitions(state)
          return { state_key: 'RESOLVED', state_name: '已解决', transition: [] }
        }
        if (args[0] === 'workitem' && args[1] === 'meta-fields') return metadata
        if (args[0] === 'workitem' && args[1] === 'update') return { data: {} }
        if (args[0] === 'workflow' && args[1] === 'transition-state') {
          state = 'RESOLVED'
          return { data: {} }
        }
        throw new Error(`unexpected args: ${args.join(' ')}`)
      },
    ),
    /未找到流转到“已关闭”的操作/,
  )
})

test('解决字段更新失败时不会继续流转状态', () => {
  const calls: string[][] = []
  assert.throws(
    () => resolveMeegleDefect(
      'rjcloud:issue:9001',
      resolution,
      (args) => {
        calls.push(args)
        if (args[0] === 'workflow' && args[1] === 'list-state-transitions') {
          return {
            state_key: 'OPEN',
            transition: [{ id: 123456, state_key: 'RESOLVED', state_name: '已解决' }],
          }
        }
        if (args[0] === 'workitem' && args[1] === 'meta-fields') return metadata
        if (args[0] === 'workitem' && args[1] === 'update') throw new Error('field update failed')
        throw new Error(`unexpected args: ${args.join(' ')}`)
      },
    ),
    /field update failed/,
  )
  assert.equal(calls.some((args) => args[1] === 'transition-state'), false)
})
