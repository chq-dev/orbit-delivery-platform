import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import {
  buildFeishuResolutionFields,
  FeishuProjectClient,
} from '../services/feishuClient.js'

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

function json(response: ServerResponse, payload: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify(payload))
}

test('飞书项目客户端完成鉴权、同步、字段映射和已解决流转', async () => {
  const calls: Array<{ method: string; path: string; token?: string; userKey?: string; body: Record<string, unknown> }> = []
  let issueState = 'OPEN'
  const server = createServer(async (request, response) => {
    const body = await readBody(request)
    calls.push({
      method: request.method ?? '',
      path: request.url ?? '',
      token: request.headers['x-plugin-token'] as string | undefined,
      userKey: request.headers['x-user-key'] as string | undefined,
      body,
    })

    if (request.url === '/open_api/authen/plugin_token') {
      assert.deepEqual(body, {
        plugin_id: 'plug-test',
        plugin_secret: 'secret-test',
        type: 0,
      })
      json(response, { data: { token: 'plugin-token', expire_time: 3600 } })
      return
    }
    if (request.url === '/open_api/projects/detail') {
      json(response, {
        data: { rjcloud: { project_key: 'rjcloud', name: 'RJ Cloud' } },
      })
      return
    }
    if (request.url === '/open_api/rjcloud/work_item/story/meta') {
      json(response, { data: { fields: [] } })
      return
    }
    if (request.url === '/open_api/rjcloud/work_item/issue/meta') {
      json(response, {
        data: {
          fields: [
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
            { field_key: 'field_953b68', field_name: '解决方案', field_type: 'multi-text' },
            { field_key: 'field_462c75', field_name: '根因分析', field_type: 'multi-text' },
            { field_key: 'field_b70e69', field_name: '影响面分析', field_type: 'multi-text' },
          ],
        },
      })
      return
    }
    if (request.url === '/open_api/rjcloud/work_item/filter') {
      const typeKey = Array.isArray(body.work_item_type_keys)
        ? String(body.work_item_type_keys[0])
        : ''
      if (typeKey === 'story') {
        json(response, { data: { work_items: [{ id: 101, name: '需求 A' }] } })
      } else {
        json(response, { data: { work_items: [{ id: 201, name: '缺陷 A' }] } })
      }
      return
    }
    if (request.url === '/open_api/rjcloud/work_item/story/query') {
      json(response, {
        data: {
          work_items: [
            {
              id: 101,
              name: '需求 A',
              description: '来自飞书的需求描述',
              priority: '高',
              owner: { user_key: '720576176214000001' },
              participants: [
                { user_key: '720576176214000001' },
                { user_key: '720576176214000002' },
              ],
              fields: [
                {
                  field_key: 'current_status_operator',
                  field_value: [{ name_cn: 'Alice', user_key: '720576176214000001' }],
                },
                {
                  field_key: 'all_participate_persons',
                  field_value: [
                    { name_cn: 'Alice', user_key: '720576176214000001' },
                    { name_cn: 'Bob', user_key: '720576176214000002' },
                  ],
                },
              ],
              updated_at: 1_700_000_000,
            },
          ],
        },
      })
      return
    }
    if (request.url === '/open_api/rjcloud/work_item/issue/query') {
      json(response, {
        data: {
          work_items: [
            {
              id: 201,
              name: '缺陷 A',
              owner: { user_key: '720576176214000003' },
              work_item_attribute: {
                work_item_status: {
                  key: issueState,
                  name: issueState === 'OPEN' ? '新' : issueState === 'RESOLVED' ? '已解决' : '已关闭',
                },
              },
              work_item_fields: [],
              fields: [
                { field_key: 'priority', field_value: '紧急' },
                { field_key: 'description', field_value: '来自飞书的缺陷描述' },
              ],
            },
          ],
        },
      })
      return
    }
    if (request.url === '/open_api/rjcloud/workflow/issue/201/node/state_change') {
      if (body.transition_id === 123456) issueState = 'RESOLVED'
      if (body.transition_id === 654321) issueState = 'CLOSED'
      json(response, { data: {} })
      return
    }
    if (request.url === '/open_api/rjcloud/work_item/issue/201/workflow/query') {
      assert.deepEqual(body, {})
      const connections = issueState === 'OPEN'
        ? [
            { transition_id: 111, state_key: 'IN PROGRESS', state_name: '接受处理' },
            { transition_id: 123456, state_key: 'RESOLVED', state_name: '已解决' },
          ]
        : issueState === 'RESOLVED'
          ? [{ transition_id: 654321, state_key: 'CLOSED', state_name: '已关闭' }]
          : []
      json(response, { data: { connections } })
      return
    }

    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ err_msg: `unexpected path ${request.url}` }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  const client = new FeishuProjectClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    projectKey: 'rjcloud',
    pluginId: 'plug-test',
    pluginSecret: 'secret-test',
    userKey: 'user-test',
  })

  try {
    const connection = await client.testConnection('story', 'issue')
    assert.equal(connection.projectName, 'RJ Cloud')

    const inbox = await client.fetchInboxItems('story', 'issue', '飞书同步')
    assert.equal(inbox.fetched, 2)
    assert.equal(inbox.skipped, 0)
    assert.deepEqual(
      inbox.items.map((item) => ({
        externalId: item.externalId,
        type: item.type,
        priority: item.priority,
        owner: item.owner,
        participants: item.participants,
      })),
      [
        {
          externalId: 'rjcloud:story:101',
          type: 'requirement',
          priority: '高',
          owner: 'Alice',
          participants: 'Alice,Bob',
        },
        {
          externalId: 'rjcloud:issue:201',
          type: 'defect',
          priority: '紧急',
          owner: '720576176214000003',
          participants: undefined,
        },
      ],
    )
    assert.equal(inbox.items[1].description, '来自飞书的缺陷描述')

    const firstResolve = await client.resolveWorkItem('rjcloud', 'issue', '201', '123456')
    assert.equal(firstResolve.stateKey, 'RESOLVED')
    assert.equal(firstResolve.alreadyResolved, false)
    assert.equal(firstResolve.alreadyClosed, false)
    assert.deepEqual(firstResolve.transitionIds, ['123456'])
    const alreadyResolved = await client.resolveWorkItem('rjcloud', 'issue', '201')
    assert.equal(alreadyResolved.stateKey, 'RESOLVED')
    assert.equal(alreadyResolved.alreadyResolved, true)
    assert.equal(alreadyResolved.alreadyClosed, false)
    assert.deepEqual(alreadyResolved.transitionIds, [])
    const metadata = await client.getWorkItemFieldMetadata('issue')
    const resolutionFields = buildFeishuResolutionFields(metadata, {
      legacyBug: false,
      introduced: true,
      solution: '修复边界判断',
      rootCause: '空值未校验',
      impact: '影响配置页面提交',
    })
    assert.equal(resolutionFields.length, 5)
    issueState = 'OPEN'
    const resolveWithResolution = await client.resolveWorkItem(
      'rjcloud',
      'issue',
      '201',
      '123456',
      resolutionFields,
    )
    assert.equal(resolveWithResolution.stateKey, 'RESOLVED')
    assert.equal(resolveWithResolution.alreadyResolved, false)
    assert.equal(resolveWithResolution.alreadyClosed, false)
    assert.deepEqual(resolveWithResolution.transitionIds, ['123456'])
    assert.equal(
      calls.filter((call) => call.path.endsWith('/workflow/query')).length,
      2,
    )
    const stateChanges = calls.filter((call) => call.path.endsWith('/node/state_change'))
    assert.equal(stateChanges.length, 2)
    assert.equal(stateChanges[0].body.transition_id, 123456)
    assert.equal(stateChanges[1].body.transition_id, 123456)
    assert.deepEqual(stateChanges[1].body.fields, [
      { field_key: 'field_880d7e', field_value: { label: '否', value: 'legacy-no' } },
      {
        field_key: 'field_e34974',
        field_value: { label: '是', value: 'introduced-yes' },
      },
      { field_key: 'field_953b68', field_value: '修复边界判断' },
      { field_key: 'field_462c75', field_value: '空值未校验' },
      { field_key: 'field_b70e69', field_value: '影响配置页面提交' },
    ])
    assert.equal(stateChanges.some((call) => call.body.transition_id === 654321), false)
    assert.equal(
      stateChanges.some((call) => JSON.stringify(call.body.fields ?? []).includes('field_7999fc')),
      false,
    )
    const authorizedCalls = calls.filter((call) => !call.path.endsWith('/plugin_token'))
    assert.ok(authorizedCalls.length > 0)
    assert.equal(authorizedCalls.every((call) => call.token === 'plugin-token'), true)
    assert.equal(authorizedCalls.every((call) => call.userKey === 'user-test'), true)
    assert.equal(calls.filter((call) => call.path.endsWith('/plugin_token')).length, 1)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})

test('飞书项目直连按分页元数据拉取全部工作项，不因服务端限制单页条数而截断', async () => {
  const storyPages: number[] = []
  const server = createServer(async (request, response) => {
    const body = await readBody(request)
    if (request.url === '/open_api/rjcloud/work_item/filter') {
      const typeKey = Array.isArray(body.work_item_type_keys)
        ? String(body.work_item_type_keys[0])
        : ''
      if (typeKey === 'story') {
        const pageNum = Number(body.page_num)
        storyPages.push(pageNum)
        const workItems = pageNum === 1
          ? [
              { id: 301, name: '分页需求 A' },
              { id: 302, name: '分页需求 B' },
            ]
          : [{ id: 303, name: '分页需求 C' }]
        json(response, {
          data: {
            work_item_list: workItems,
            pagination: {
              total: 3,
              page_size: 20,
              page_num: pageNum,
              has_more: pageNum === 1,
            },
          },
        })
        return
      }
      json(response, {
        data: { work_item_list: [], pagination: { total: 0, has_more: false } },
      })
      return
    }
    if (request.url === '/open_api/rjcloud/work_item/story/query') {
      json(response, { data: { work_items: [] } })
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ err_msg: `unexpected path ${request.url}` }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  const client = new FeishuProjectClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    projectKey: 'rjcloud',
    accessToken: 'open-api-token',
    userKey: 'user-test',
  })

  try {
    const inbox = await client.fetchInboxItems('story', 'issue', '飞书同步')
    assert.deepEqual(storyPages, [1, 2])
    assert.equal(inbox.fetched, 3)
    assert.equal(inbox.skipped, 0)
    assert.deepEqual(
      inbox.items.map((item) => item.externalId),
      ['rjcloud:story:301', 'rjcloud:story:302', 'rjcloud:story:303'],
    )
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})

const numericOwnerKey = '7160509105839292444'
const numericParticipantKey = '7160509105839292445'

function numericUserServer() {
  return createServer(async (request, response) => {
    const body = await readBody(request)
    if (request.url === '/open_api/rjcloud/work_item/filter') {
      const typeKey = Array.isArray(body.work_item_type_keys)
        ? String(body.work_item_type_keys[0])
        : ''
      json(response, {
        data: {
          work_items: typeKey === 'story' ? [{ id: 701, name: '数字编号负责人' }] : [],
          pagination: { total: typeKey === 'story' ? 1 : 0, has_more: false },
        },
      })
      return
    }
    if (request.url === '/open_api/rjcloud/work_item/story/query') {
      json(response, {
        data: {
          work_items: [
            {
              id: 701,
              name: '数字编号负责人',
              owner: { user_key: numericOwnerKey },
              fields: [
                {
                  field_key: 'all_participate_persons',
                  field_value: [
                    { user_key: numericOwnerKey },
                    { user_key: numericParticipantKey },
                  ],
                },
              ],
              updated_at: '2026-12-23T02:00:00.000Z',
            },
          ],
        },
      })
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ err_msg: `unexpected path ${request.url}` }))
  })
}

test('飞书项目直连将数字负责人和参与人编号解析为姓名', async () => {
  const server = numericUserServer()
  const resolverCalls: string[][] = []
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  const client = new FeishuProjectClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    projectKey: 'rjcloud',
    accessToken: 'open-api-token',
    userKey: 'user-test',
    resolvePersonNames: async (userKeys) => {
      resolverCalls.push([...userKeys])
      return new Map([
        [numericOwnerKey, '陈华娶'],
        [numericParticipantKey, '范起柳'],
      ])
    },
  })

  try {
    const inbox = await client.fetchInboxItems('story', 'issue', '飞书同步')
    assert.deepEqual(resolverCalls, [[numericOwnerKey, numericParticipantKey]])
    assert.equal(inbox.items[0]?.owner, '陈华娶')
    assert.equal(inbox.items[0]?.participants, '陈华娶,范起柳')
    assert.deepEqual(inbox.warnings, [])
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})

test('人员姓名解析失败或未配置时保留数字编号并返回警告', async () => {
  const server = numericUserServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  const baseConfig = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    projectKey: 'rjcloud',
    accessToken: 'open-api-token',
    userKey: 'user-test',
  }

  try {
    const failed = new FeishuProjectClient({
      ...baseConfig,
      resolvePersonNames: async () => {
        throw new Error('meegle user search 不可用')
      },
    })
    const failedInbox = await failed.fetchInboxItems('story', 'issue', '飞书同步')
    assert.equal(failedInbox.items[0]?.owner, numericOwnerKey)
    assert.equal(
      failedInbox.items[0]?.participants,
      `${numericOwnerKey},${numericParticipantKey}`,
    )
    assert.match(failedInbox.warnings.join('；'), /人员姓名解析失败.*meegle user search 不可用/)

    const unconfigured = new FeishuProjectClient(baseConfig)
    const unconfiguredInbox = await unconfigured.fetchInboxItems('story', 'issue', '飞书同步')
    assert.equal(unconfiguredInbox.items[0]?.owner, numericOwnerKey)
    assert.match(unconfiguredInbox.warnings.join('；'), /未配置人员姓名解析器/)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})

test('飞书项目直连解析当前节点、角色负责人和全部人员，避免关联人被漏掉', async () => {
  const queryBodies: Array<Record<string, unknown>> = []
  const server = createServer(async (request, response) => {
    const body = await readBody(request)
    if (request.url === '/open_api/rjcloud/work_item/filter') {
      const typeKey = Array.isArray(body.work_item_type_keys)
        ? String(body.work_item_type_keys[0])
        : ''
      if (typeKey === 'story') {
        json(response, {
          data: [
            { id: 601, name: '需求 A' },
            { id: 602, name: '需求 B' },
            { id: 603, name: '需求 C' },
          ],
          pagination: { total: 3, has_more: false },
        })
      } else {
        json(response, {
          data: [],
          pagination: { total: 0, has_more: false },
        })
      }
      return
    }
    if (request.url === '/open_api/rjcloud/work_item/story/query') {
      queryBodies.push(body)
      json(response, {
        data: [
          {
            id: 601,
            name: '需求 A',
            current_nodes: [{ owners: ['alice'] }],
            fields: [
              {
                field_key: 'role_owners',
                field_alias: '角色负责人',
                field_value: [{ role: 'frontDev', owners: ['user-test', 'alice'] }],
              },
            ],
          },
          {
            id: 602,
            name: '需求 B',
            current_nodes: [{ owners: ['user-test'] }],
            fields: [
              {
                field_key: 'role_owners',
                field_value: [{ role: 'reporter', owners: ['alice'] }],
              },
            ],
          },
          {
            work_item_attribute: {
              work_item_id: 603,
              work_item_name: '需求 C',
              update_time: '2026-12-15T11:23:27+08:00',
            },
            work_item_current_node: [
              { owners: [{ name: '陈华娶', key: 'user-test' }] },
            ],
            work_item_fields: [
              {
                key: 'current_status_operator',
                name: '当前负责人',
                value: [{ name: '陈华娶', key: 'user-test' }],
              },
              {
                key: '0698d183deb535b793fd2f7fc6e62095',
                name: '全部人员',
                value: [
                  { name_cn: '陈华娶', user_key: 'user-test' },
                  { name_cn: '范起柳', user_key: 'fan-qiliu' },
                ],
              },
            ],
          },
        ],
      })
      return
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ err_msg: `unexpected path ${request.url}` }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  const client = new FeishuProjectClient({
    baseUrl: `http://127.0.0.1:${address.port}`,
    projectKey: 'rjcloud',
    accessToken: 'open-api-token',
    userKey: 'user-test',
  })

  try {
    const inbox = await client.fetchInboxItems('story', 'issue', '飞书同步')
    const items = new Map(inbox.items.map((item) => [item.externalId, item]))

    assert.equal(queryBodies.length, 1)
    assert.deepEqual(queryBodies[0].expand, {
      need_workflow: true,
      need_multi_text: true,
      need_user_detail: true,
    })

    const first = items.get('rjcloud:story:601')
    assert.equal(first?.owner, 'alice')
    assert.deepEqual(first?.participants?.split(',').sort(), ['alice', 'user-test'])

    const second = items.get('rjcloud:story:602')
    assert.equal(second?.owner, 'user-test')
    assert.deepEqual(second?.participants?.split(',').sort(), ['alice', 'user-test'])

    const third = items.get('rjcloud:story:603')
    assert.equal(third?.title, '需求 C')
    assert.equal(third?.owner, '陈华娶')
    assert.equal(third?.participants, '陈华娶,范起柳')
    assert.notEqual(third?.updatedAt, '2026-12-15T11:23:27+08:00')
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})
