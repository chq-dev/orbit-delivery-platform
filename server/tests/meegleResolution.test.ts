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

function workflowState(state: string) {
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
      // 即使飞书工作流提供了后续关闭流转，交付流程也不得自动执行。
      transition: [
        { id: 123457, state_key: 'CLOSED', state_name: '已关闭' },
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

test('Meegle 外部授权模式只流转到已解决并复核真实状态，不自动关闭', () => {
  const calls: string[][] = []
  let state = 'OPEN'
  const result = resolveMeegleDefect(
    'rjcloud:issue:9001',
    resolution,
    (args) => {
      calls.push(args)
      if (args[0] === 'workflow' && args[1] === 'list-state-transitions') {
        return workflowState(state)
      }
      if (args[0] === 'workitem' && args[1] === 'meta-fields') return metadata
      if (args[0] === 'workitem' && args[1] === 'update') return { data: {} }
      if (args[0] === 'workflow' && args[1] === 'transition-state') {
        const transitionId = args[args.indexOf('--transition-id') + 1]
        assert.equal(transitionId, '123456')
        state = 'RESOLVED'
        return { data: { transition_id: transitionId } }
      }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    },
  )

  assert.equal(result.stateKey, 'RESOLVED')
  assert.equal(result.stateName, '已解决')
  assert.equal(result.alreadyResolved, false)
  assert.equal(result.alreadyClosed, false)
  assert.equal(result.resolutionTransitionId, '123456')
  assert.equal(result.transitionId, '123456')
  assert.deepEqual(result.transitionIds, ['123456'])
  assert.equal(result.closeTransitionId, undefined)

  const listCalls = calls.filter((args) =>
    args[0] === 'workflow' && args[1] === 'list-state-transitions')
  assert.equal(listCalls.length, 2)
  const updateIndexes = calls
    .map((args, index) => (args[0] === 'workitem' && args[1] === 'update' ? index : -1))
    .filter((index) => index >= 0)
  const transitionIndexes = calls
    .map((args, index) => (args[0] === 'workflow' && args[1] === 'transition-state' ? index : -1))
    .filter((index) => index >= 0)
  assert.equal(updateIndexes.length, 1)
  assert.equal(transitionIndexes.length, 1)
  assert.ok(updateIndexes[0] < transitionIndexes[0])

  const fields = JSON.parse(
    calls[updateIndexes[0]][calls[updateIndexes[0]].indexOf('--fields') + 1],
  ) as Array<{ field_key: string; field_value: unknown }>
  assert.equal(fields.length, 5)
  assert.deepEqual(fields[0], { field_key: 'field_880d7e', field_value: 'legacy-no' })
  assert.equal(calls[transitionIndexes[0]].includes('--fields'), false)
})

test('Meegle 外部授权模式已解决时补写解决信息并幂等返回', () => {
  const calls: string[][] = []
  const result = resolveMeegleDefect(
    'rjcloud:issue:9001',
    resolution,
    (args) => {
      calls.push(args)
      if (args[0] === 'workflow' && args[1] === 'list-state-transitions') {
        return workflowState('RESOLVED')
      }
      if (args[0] === 'workitem' && args[1] === 'meta-fields') return metadata
      if (args[0] === 'workitem' && args[1] === 'update') return { data: {} }
      throw new Error(`unexpected args: ${args.join(' ')}`)
    },
  )

  assert.equal(result.stateKey, 'RESOLVED')
  assert.equal(result.stateName, '已解决')
  assert.equal(result.alreadyResolved, true)
  assert.equal(result.alreadyClosed, false)
  assert.deepEqual(result.transitionIds, [])
  assert.equal(calls.filter((args) => args[0] === 'workitem' && args[1] === 'update').length, 1)
  assert.equal(calls.some((args) => args[1] === 'transition-state'), false)
})

test('Meegle 外部授权模式已关闭时补写解决信息并幂等返回', () => {
  const calls: string[][] = []
  const result = resolveMeegleDefect(
    'rjcloud:issue:9001',
    resolution,
    (args) => {
      calls.push(args)
      if (args[0] === 'workflow' && args[1] === 'list-state-transitions') {
        return workflowState('CLOSED')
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

test('Meegle 工作流缺少已解决流转时明确失败且不写入字段', () => {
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
            state_name: '新',
            transition: [
              { id: 123455, state_key: 'IN PROGRESS', state_name: '接受处理' },
            ],
          }
        }
        if (args[0] === 'workitem' && args[1] === 'meta-fields') return metadata
        throw new Error(`unexpected args: ${args.join(' ')}`)
      },
    ),
    /未找到流转到“已解决”的操作（当前状态：新）/,
  )
  assert.equal(calls.some((args) => args[0] === 'workitem' && args[1] === 'update'), false)
})

test('Meegle 解决流转提交后若状态未变为已解决则失败', () => {
  let state = 'OPEN'
  assert.throws(
    () => resolveMeegleDefect(
      'rjcloud:issue:9001',
      resolution,
      (args) => {
        if (args[0] === 'workflow' && args[1] === 'list-state-transitions') {
          return workflowState(state)
        }
        if (args[0] === 'workitem' && args[1] === 'meta-fields') return metadata
        if (args[0] === 'workitem' && args[1] === 'update') return { data: {} }
        if (args[0] === 'workflow' && args[1] === 'transition-state') return { data: {} }
        throw new Error(`unexpected args: ${args.join(' ')}`)
      },
    ),
    /解决流转已提交，但当前状态仍为：新/,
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
          return workflowState('OPEN')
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
