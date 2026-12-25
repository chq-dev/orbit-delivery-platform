import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildFailedDeliveryPipelinePayload,
  buildCodexExecArgs,
  buildLocalDeliveryCommand,
  classifyLocalDeliveryFailure,
  createLocalDeliveryAgentSteps,
  deliveryTimeoutFailureMessage,
  describeFetchError,
  failedDeliveryStageIndex,
  fetchJsonWithRetry,
  localDeliveryBootstrapEndpoints,
  loadPreloadedDeliveryBootstrap,
  parseLocalDeliveryAgentRequest,
  parsePreloadedLocalDeliveryBootstrap,
  resolveLocalDeliveryBranch,
  resolveLocalDeliveryFailureStep,
  resolveLocalDeliveryTarget,
  supportsLocalDeliveryContract,
  updateLocalDeliveryAgentStep,
} from '../services/localDeliveryAgentService.js'

const request = {
  workItemId: 'REQ-1082',
  repoId: 'repo-1',
  autoCommit: true,
  pushAfterAcceptance: true,
  runBuild: true,
  autoClose: true,
  temporaryCheckout: false,
}

test('一键交付请求只接受受控参数，不允许浏览器下发本地路径', () => {
  assert.deepEqual(parseLocalDeliveryAgentRequest(request), request)
  assert.equal(
    parseLocalDeliveryAgentRequest({ ...request, runBuild: false }).runBuild,
    false,
  )
  assert.throws(
    () =>
      parseLocalDeliveryAgentRequest({
        ...request,
        localPath: '/Users/example/sme-main',
      }),
    /不支持交付参数：localPath/,
  )
  assert.throws(
    () => parseLocalDeliveryAgentRequest({ ...request, workItemId: '../shell' }),
    /工作项格式不正确/,
  )
  assert.throws(
    () => parseLocalDeliveryAgentRequest({ ...request, autoCommit: false }),
    /未启用自动提交时不能推送/,
  )
  assert.throws(
    () =>
      parseLocalDeliveryAgentRequest({
        ...request,
        pushAfterAcceptance: false,
      }),
    /自动解决飞书缺陷需要启用提交后推送/,
  )
})

test('一键交付路径和分支只从平台仓库配置解析', () => {
  const target = resolveLocalDeliveryTarget(
    {
      repositories: [
        {
          id: 'repo-1',
          name: 'sme-main',
          localPath: '/Users/chenhuaqu/sme/sme-main',
          branch: 'dev-harvey',
        },
      ],
      workItems: [
        {
          id: 'REQ-1082',
          title: '测试需求',
          repoId: 'repo-1',
          branch: 'work-item-branch',
        },
      ],
    },
    request,
  )
  assert.equal(target.localPath, '/Users/chenhuaqu/sme/sme-main')
  assert.equal(target.branch, 'dev-harvey')
  assert.throws(
    () =>
      resolveLocalDeliveryTarget(
        {
          repositories: [{ id: 'repo-1', branch: 'dev-harvey' }],
          workItems: [{ id: 'REQ-1082' }],
        },
        request,
      ),
    /尚未配置当前客户端的代码路径/,
  )
})

test('本机代理的仓库路径映射优先于平台共享路径', () => {
  const target = resolveLocalDeliveryTarget(
    {
      repositories: [
        {
          id: 'repo-1',
          name: 'sme-main',
          localPath: '/Users/shinya/Documents/workspace/SME/basic-component-cloud',
          branch: 'dev-harvey',
        },
      ],
      workItems: [{ id: 'REQ-1082', repoId: 'repo-1' }],
    },
    request,
    { 'repo-1': '/Users/chenhuaqu/sme/sme-main' },
  )
  assert.equal(target.localPath, '/Users/chenhuaqu/sme/sme-main')
  assert.equal(target.branch, 'dev-harvey')
})

test('本机实际分支优先于平台默认分支，并标记已适配', () => {
  assert.deepEqual(resolveLocalDeliveryBranch('dev-harvey', 'main-harvey'), {
    branch: 'dev-harvey',
    configuredBranch: 'main-harvey',
    adapted: true,
  })
  assert.deepEqual(resolveLocalDeliveryBranch('main-harvey', 'main-harvey'), {
    branch: 'main-harvey',
    configuredBranch: 'main-harvey',
    adapted: false,
  })
  assert.deepEqual(resolveLocalDeliveryBranch('feature/local', ''), {
    branch: 'feature/local',
    configuredBranch: undefined,
    adapted: false,
  })
  assert.throws(() => resolveLocalDeliveryBranch('', 'main-harvey'), /无法读取本地仓库当前分支/)
})

test('本机交付启动只读取仓库清单与当前工作项，不拉取全量工作项', () => {
  const endpoints = localDeliveryBootstrapEndpoints(
    'https://orbit.example.com/',
    'BUG-5573',
  )
  assert.deepEqual(endpoints, {
    repositories: 'https://orbit.example.com/api/repositories',
    workItem: 'https://orbit.example.com/api/work-items/BUG-5573/delivery-context',
  })
  assert.equal(endpoints.repositories.includes('/bootstrap'), false)
  assert.equal(
    localDeliveryBootstrapEndpoints('https://orbit.example.com', 'REQ/1082').workItem,
    'https://orbit.example.com/api/work-items/REQ%2F1082/delivery-context',
  )
})

test('平台未配置默认分支时仍可使用本机实际分支', () => {
  const target = resolveLocalDeliveryTarget(
    {
      repositories: [{ id: 'repo-1', localPath: '/Users/example/sme-main' }],
      workItems: [{ id: 'REQ-1082', repoId: 'repo-1' }],
    },
    request,
  )
  assert.equal(target.branch, undefined)
  assert.equal(resolveLocalDeliveryBranch('main-harvey', target.branch).branch, 'main-harvey')
})

test('一键交付命令通过 argv 传递并自动授权推送确认', () => {
  assert.deepEqual(
    buildLocalDeliveryCommand({
      platformBaseUrl: 'http://8.145.45.84:8787',
      ...request,
      localPath: '/Users/chenhuaqu/sme/sme-main',
      branch: 'dev-harvey',
    }),
    [
      'run',
      'deliver:local',
      '--',
      '--api',
      'http://8.145.45.84:8787',
      '--work-item',
      'REQ-1082',
      '--repo',
      'repo-1',
      '--path',
      '/Users/chenhuaqu/sme/sme-main',
      '--branch',
      'dev-harvey',
      '--run',
      '--push',
      '--yes',
      '--build',
      '--close',
    ],
  )

  const localOnly = buildLocalDeliveryCommand({
    platformBaseUrl: 'http://8.145.45.84:8787',
    ...request,
    autoCommit: false,
    pushAfterAcceptance: false,
    autoClose: false,
    localPath: '/Users/chenhuaqu/sme/sme-main',
    branch: 'dev-harvey',
  })
  assert.equal(localOnly.includes('--no-commit'), true)
  assert.equal(localOnly.includes('--push'), false)
  assert.equal(localOnly.includes('--yes'), false)
  assert.equal(localOnly.includes('--close'), false)

  const withoutBuild = buildLocalDeliveryCommand({
    platformBaseUrl: 'http://8.145.45.84:8787',
    ...request,
    runBuild: false,
    localPath: '/Users/chenhuaqu/sme/sme-main',
    branch: 'dev-harvey',
  })
  assert.equal(withoutBuild.includes('--no-build'), true)
  assert.equal(withoutBuild.includes('--build'), false)

  assert.throws(
    () =>
      buildLocalDeliveryCommand({
        platformBaseUrl: 'http://8.145.45.84:8787',
        ...request,
        pushAfterAcceptance: false,
        autoClose: true,
        localPath: '/Users/chenhuaqu/sme/sme-main',
        branch: 'dev-harvey',
      }),
    /自动解决飞书缺陷需要启用提交后推送/,
  )
})

test('Codex 参数用 -- 隔离图片参数与提示词，避免提示词被当作图片吞掉', () => {
  const args = buildCodexExecArgs({
    checkout: '/Users/example/sme-main',
    prompt: '实现需求并生成报告',
    lastMessagePath: '/tmp/codex-last-message.md',
    imagePaths: ['/tmp/design shot.jpg'],
    mcpArgs: ['-c', 'mcp_servers.feishu.command=lark-mcp'],
  })
  const separator = args.indexOf('--')
  assert.ok(separator > args.indexOf('--image'))
  assert.equal(args[separator + 1], '实现需求并生成报告')
  assert.equal(args.at(-1), '实现需求并生成报告')
  assert.equal(args.includes('/tmp/design shot.jpg'), true)
  assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write')

  const commitArgs = buildCodexExecArgs({
    checkout: '/Users/example/sme-main',
    prompt: '创建 AICR 提交',
    lastMessagePath: '/tmp/codex-commit-last-message.md',
    imagePaths: [],
    mcpArgs: [],
    sandbox: 'danger-full-access',
  })
  assert.equal(commitArgs[commitArgs.indexOf('--sandbox') + 1], 'danger-full-access')
})

test('Codex 失败不会因输出中的 autoCommit 被误归到提交步骤', () => {
  assert.equal(
    classifyLocalDeliveryFailure(
      'Codex 执行失败，退出码 1\n{"autoCommit": true, "promptFile": "/tmp/prompt.md"}',
    ),
    'codex',
  )
  assert.equal(
    classifyLocalDeliveryFailure(
      'Codex 已结束，但没有检测到非 Markdown 代码文件变更\nLOCAL_DELIVERY_STAGE:connectivity 已隔离客户端原有未提交变更 1 个',
    ),
    'coding',
  )
  assert.equal(classifyLocalDeliveryFailure('推送失败：remote rejected'), 'commit')
  assert.equal(classifyLocalDeliveryFailure('未启用自动提交代码；代码保留在工作区'), 'commit')
  assert.equal(
    classifyLocalDeliveryFailure('平台已记录失败流水线 RUN-2411，但本次交付失败'),
    'writeback',
  )
})

test('连通性、需求分析、LDD 与编码失败会落到新步骤和对应平台阶段', () => {
  assert.equal(
    resolveLocalDeliveryFailureStep('deliveryContractVersion 不支持', 'connectivity'),
    'connectivity',
  )
  assert.equal(failedDeliveryStageIndex('契约失败', 'connectivity'), 0)
  assert.equal(resolveLocalDeliveryFailureStep('Codex 执行失败：超时', 'analysis'), 'analysis')
  assert.equal(failedDeliveryStageIndex('Codex 执行失败', 'analysis'), 0)
  assert.equal(resolveLocalDeliveryFailureStep('Codex 执行失败：超时', 'ldd'), 'ldd')
  assert.equal(failedDeliveryStageIndex('Codex 执行失败', 'ldd'), 1)
  assert.equal(resolveLocalDeliveryFailureStep('Codex 执行失败：超时', 'coding'), 'coding')
  assert.equal(failedDeliveryStageIndex('Codex 执行失败', 'coding'), 2)
})

test('提交失败会定位到提交阶段，并由本机代理生成失败流水线兜底载荷', () => {
  const message =
    '创建本地交付提交失败：提交者姓名检查失败：git user.name 必须为中文真实姓名'
  const failedStepKey = resolveLocalDeliveryFailureStep(message, 'codex')
  assert.equal(failedStepKey, 'commit')
  assert.equal(failedDeliveryStageIndex(message, failedStepKey), 4)

  const steps = createLocalDeliveryAgentSteps()
  updateLocalDeliveryAgentStep(steps, 'connectivity', 'success', '平台与仓库校验通过')
  updateLocalDeliveryAgentStep(steps, 'analysis', 'success', '需求分析完成')
  updateLocalDeliveryAgentStep(steps, 'ldd', 'success', '业务 LDD 已生成')
  updateLocalDeliveryAgentStep(steps, 'coding', 'success', '业务编码完成')
  const payload = buildFailedDeliveryPipelinePayload({
    workItemId: 'REQ-1082',
    repoId: 'repo-1',
    branch: 'main-harvey',
    localPath: '/Users/chenhuaqu/sme/sme-main',
    error: message,
    failedStepKey,
    autoCommit: true,
    steps,
  })
  assert.equal(payload.outcome, 'failed')
  assert.equal(payload.failedStageIndex, 4)
  const stageResults = payload.stageResults as Array<{ index: number; status: string }>
  assert.equal(stageResults[0].status, 'success')
  assert.equal(stageResults[2].status, 'success')
  assert.equal(stageResults[4].status, 'failed')
  assert.equal(stageResults[5].status, 'pending')
})

test('失败流水线兜底载荷会截断超长错误并标记对应证据阶段', () => {
  const message = `缺少 delivery-artifacts 中的设计报告：${'x'.repeat(5_000)}`
  assert.equal(failedDeliveryStageIndex(message, 'evidence'), 1)
  const payload = buildFailedDeliveryPipelinePayload({
    workItemId: 'REQ-1082',
    repoId: 'repo-1',
    error: message,
    failedStepKey: 'evidence',
    autoCommit: true,
  })
  assert.equal(String(payload.error).length, 4_000)
  assert.equal(payload.failedStageIndex, 1)
})

test('旧服务端缺少交付契约字段时拒绝执行本机交付', () => {
  assert.equal(supportsLocalDeliveryContract({ status: 'ok' }), false)
  assert.equal(supportsLocalDeliveryContract({ deliveryContractVersion: undefined }), false)
  assert.equal(supportsLocalDeliveryContract(null), false)
  assert.equal(supportsLocalDeliveryContract({ deliveryContractVersion: 0 }), false)
  assert.equal(supportsLocalDeliveryContract({ deliveryContractVersion: 1 }), false)
  assert.equal(supportsLocalDeliveryContract({ deliveryContractVersion: '2' }), false)
  assert.equal(supportsLocalDeliveryContract({ deliveryContractVersion: 3 }), false)
  assert.equal(supportsLocalDeliveryContract({ deliveryContractVersion: 4 }), true)
})

test('本机交付步骤会记录运行、成功、失败与日志', () => {
  const steps = createLocalDeliveryAgentSteps()
  assert.equal(steps.length, 7)
  assert.deepEqual(
    steps.map((step) => step.name),
    ['连通性校验', '需求分析', '业务 LDD', '业务编码', '检查证据', '提交推送', '回写并解决缺陷'],
  )
  assert.equal(steps.every((step) => step.status === 'pending'), true)
  const running = updateLocalDeliveryAgentStep(steps, 'connectivity', 'running', '连接平台')
  assert.equal(running?.status, 'running')
  assert.ok(running?.startedAt)
  const failed = updateLocalDeliveryAgentStep(steps, 'connectivity', 'failed', '连接超时')
  assert.equal(failed?.status, 'failed')
  assert.equal(failed?.log, '连接超时')
  assert.ok(failed?.finishedAt)
})

test('缺陷交付步骤不包含业务 LDD，并使用缺陷分析文案', () => {
  const steps = createLocalDeliveryAgentSteps('defect')
  assert.deepEqual(
    steps.map((step) => step.key),
    ['connectivity', 'analysis', 'coding', 'evidence', 'commit', 'writeback'],
  )
  assert.equal(steps.find((step) => step.key === 'analysis')?.name, '缺陷分析')
  assert.match(steps.find((step) => step.key === 'coding')?.description ?? '', /修复方案/)
})

test('平台请求遇到瞬时连接失败会重试并返回成功结果', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  const retries: string[] = []
  globalThis.fetch = (async () => {
    calls += 1
    if (calls < 3) {
      throw new TypeError('fetch failed', {
        cause: { code: 'UND_ERR_CONNECT_TIMEOUT', message: 'Connect Timeout Error' },
      })
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const result = await fetchJsonWithRetry<{ ok: boolean }>('http://example.test/health', {
      attempts: 3,
      timeoutMs: 1_000,
      onRetry: ({ error }) => retries.push(error),
    })
    assert.deepEqual(result, { ok: true })
    assert.equal(calls, 3)
    assert.equal(retries.length, 2)
    assert.match(retries[0], /UND_ERR_CONNECT_TIMEOUT/)
    assert.match(describeFetchError(new TypeError('fetch failed', {
      cause: { code: 'ECONNRESET' },
    })), /ECONNRESET/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('交付超时按已进入的阶段生成可分类的失败信息', () => {
  const connectivity = deliveryTimeoutFailureMessage(
    'LOCAL_DELIVERY_STAGE:connectivity\n',
    45 * 60_000,
  )
  assert.match(connectivity, /读取平台失败：本机交付执行超时/)
  assert.equal(classifyLocalDeliveryFailure(connectivity), 'platform')
  assert.equal(resolveLocalDeliveryFailureStep(connectivity, 'connectivity'), 'connectivity')

  const coding = deliveryTimeoutFailureMessage('LOCAL_DELIVERY_STAGE:codex\n', 45 * 60_000)
  assert.match(coding, /Codex 执行失败：本机交付执行超时/)
  assert.equal(classifyLocalDeliveryFailure(coding), 'codex')

  const evidence = deliveryTimeoutFailureMessage(
    'LOCAL_DELIVERY_STAGE:codex\nLOCAL_DELIVERY_STAGE:evidence\n',
    45 * 60_000,
  )
  assert.match(evidence, /检查交付证据失败：本机交付执行超时/)

  const commit = deliveryTimeoutFailureMessage(
    'LOCAL_DELIVERY_STAGE:codex\nLOCAL_DELIVERY_STAGE:commit\n',
    45 * 60_000,
  )
  assert.match(commit, /创建本地交付提交失败.*aicr-commit 未完成/)
  assert.equal(classifyLocalDeliveryFailure(commit), 'commit')

  const push = deliveryTimeoutFailureMessage(
    'LOCAL_DELIVERY_STAGE:commit\nLOCAL_DELIVERY_STAGE:push\n',
    45 * 60_000,
  )
  assert.match(push, /推送失败：本机交付执行超时/)
  assert.equal(classifyLocalDeliveryFailure(push), 'commit')

  const writeback = deliveryTimeoutFailureMessage(
    'LOCAL_DELIVERY_STAGE:push\nLOCAL_DELIVERY_STAGE:writeback\n',
    45 * 60_000,
  )
  assert.match(writeback, /回写平台超时/)
  assert.equal(classifyLocalDeliveryFailure(writeback), 'writeback')
  assert.equal(
    resolveLocalDeliveryFailureStep(
      '回写平台交付结果失败（HTTP 422）：解决飞书缺陷前必须生成解决信息',
      'connectivity',
      'writeback',
    ),
    'writeback',
  )
})

test('本机代理预取的仓库与交付上下文可直接复用并保留仓库完整字段', () => {
  const bootstrap = parsePreloadedLocalDeliveryBootstrap({
    repositories: [
      {
        id: 'repo-2',
        name: 'ryapp',
        localPath: '/Users/chenhuaqu/ryapp/ryapp',
        buildEnabled: true,
        deviceType: 'AP',
      },
    ],
    deliveryContext: {
      workItem: { id: 'BUG-13968', type: 'defect', title: '测试缺陷' },
      requirementBreakdown: '',
      designReference: '',
      defectNote: '复现步骤',
    },
  })
  assert.equal(bootstrap.repositories.length, 1)
  assert.equal(bootstrap.repositories[0].buildEnabled, true)
  assert.equal(bootstrap.deliveryContext.workItem.id, 'BUG-13968')
  assert.equal(bootstrap.deliveryContext.defectNote, '复现步骤')
})

test('预取数据缺少仓库数组或工作项时抛出格式错误供调用方回退', () => {
  assert.throws(
    () => parsePreloadedLocalDeliveryBootstrap(null),
    /预取的交付数据格式不正确/,
  )
  assert.throws(
    () => parsePreloadedLocalDeliveryBootstrap({ repositories: {}, deliveryContext: {} }),
    /预取的仓库配置格式不正确/,
  )
  assert.throws(
    () => parsePreloadedLocalDeliveryBootstrap({ repositories: [], deliveryContext: {} }),
    /预取的工作项数据格式不正确/,
  )
  assert.throws(
    () => parsePreloadedLocalDeliveryBootstrap({ repositories: [], deliveryContext: { workItem: [] } }),
    /预取的工作项数据格式不正确/,
  )
})

test('预取文件有效时读取后删除临时文件并清理环境变量', () => {
  const env: NodeJS.ProcessEnv = {
    ORBIT_DELIVERY_BOOTSTRAP_FILE: '/tmp/orbit-delivery-bootstrap/bootstrap.json',
  }
  let removed = ''
  const loaded = loadPreloadedDeliveryBootstrap(env, {
    readFile: () =>
      JSON.stringify({
        repositories: [{ id: 'repo-2', localPath: '/Users/chenhuaqu/ryapp/ryapp' }],
        deliveryContext: { workItem: { id: 'BUG-13968' } },
      }),
    removeFile: (path) => {
      removed = path
    },
  })
  assert.equal(loaded?.repositories[0].id, 'repo-2')
  assert.equal(loaded?.deliveryContext.workItem.id, 'BUG-13968')
  assert.equal(removed, '/tmp/orbit-delivery-bootstrap/bootstrap.json')
  assert.equal(env.ORBIT_DELIVERY_BOOTSTRAP_FILE, undefined)
})

test('预取文件损坏或结构无效时回退到平台读取并清理临时文件', () => {
  const warnings: string[] = []
  const env: NodeJS.ProcessEnv = { ORBIT_DELIVERY_BOOTSTRAP_FILE: '/tmp/orbit-bootstrap.json' }
  let removed = ''
  const invalid = loadPreloadedDeliveryBootstrap(env, {
    readFile: () => JSON.stringify({ repositories: [], deliveryContext: {} }),
    removeFile: (path) => {
      removed = path
    },
    warn: (message) => warnings.push(message),
  })
  assert.equal(invalid, undefined)
  assert.equal(removed, '/tmp/orbit-bootstrap.json')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /本机代理预取的交付数据不可用/)
  assert.equal(env.ORBIT_DELIVERY_BOOTSTRAP_FILE, undefined)

  const broken = loadPreloadedDeliveryBootstrap(
    { ORBIT_DELIVERY_BOOTSTRAP_FILE: '/tmp/orbit-bootstrap-broken.json' },
    {
      readFile: () => '{not json',
      removeFile: () => undefined,
      warn: () => undefined,
    },
  )
  assert.equal(broken, undefined)
})

test('未提供预取文件时不读取平台数据也不产生告警', () => {
  let warned = false
  const loaded = loadPreloadedDeliveryBootstrap(
    {},
    {
      readFile: () => {
        throw new Error('不应读取文件')
      },
      warn: () => {
        warned = true
      },
    },
  )
  assert.equal(loaded, undefined)
  assert.equal(warned, false)
})
