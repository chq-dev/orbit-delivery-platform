import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isNumericPersonKey,
  mergeReadableParticipants,
  mergePersonDisplayText,
  personDisplayText,
  preferReadableOwner,
} from '../services/personDisplay.js'

test('人员展示文本支持纯 user_key、user_value_list 与姓名优先', () => {
  const userKey = '7160509105839292444'
  assert.equal(personDisplayText({ user_key: userKey }), userKey)
  assert.equal(typeof personDisplayText({ user_key: userKey }), 'string')
  assert.equal(
    personDisplayText({
      user_value_list: [
        { user_key: '7160509105839292444', name_cn: '陈华娶' },
        { user_key: '7160509105839292445', name_cn: '范起柳' },
      ],
    }),
    '陈华娶,范起柳',
  )
  assert.equal(
    personDisplayText({ name_cn: '陈华娶', user_key: '7160509105839292444' }),
    '陈华娶',
  )
})

test('人员展示文本支持嵌套包装、空值回退、多人去重和中文逗号', () => {
  assert.equal(
    personDisplayText({
      name: '外层名称不应覆盖人员字段',
      field_value: {
        value: {
          user_value_list: [
            { name_cn: '', display_name: '范起柳', user_key: '7160509105839292445' },
          ],
        },
      },
    }),
    '范起柳',
  )
  assert.equal(
    personDisplayText({
      field_value: { value: { user_key: '7160509105839292444' } },
    }),
    '7160509105839292444',
  )
  assert.equal(mergePersonDisplayText('陈华娶，范起柳', '范起柳,Alice'), '陈华娶,范起柳,Alice')
})

test('未解析的数字编号不会覆盖已有人名，新姓名仍可正常更新', () => {
  const ownerKey = '7160509105839292444'
  const participantKey = '7160509105839292445'

  assert.equal(isNumericPersonKey(ownerKey), true)
  assert.equal(isNumericPersonKey('陈华娶'), false)
  assert.equal(preferReadableOwner('陈华娶', ownerKey), '陈华娶')
  assert.equal(preferReadableOwner('陈华娶', `${ownerKey},Alice`), '陈华娶,Alice')
  assert.equal(preferReadableOwner('陈华娶', '范起柳'), '范起柳')

  assert.equal(
    mergeReadableParticipants('陈华娶,范起柳', `${ownerKey},${participantKey}`),
    '陈华娶,范起柳',
  )
  assert.equal(
    mergeReadableParticipants('陈华娶,范起柳', `${ownerKey},Alice`),
    '陈华娶,范起柳,Alice',
  )
  assert.equal(
    mergeReadableParticipants('陈华娶,范起柳', 'Alice,Bob'),
    'Alice,Bob',
  )
})
