import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { createDatabase } from '../db/database.js'
import { CredentialVault } from '../security/vault.js'
import { createAccount } from '../services/accountService.js'
import {
  completeFeishuAgentCommand,
  recordFeishuAgentHeartbeat,
} from '../services/feishuAgentBridgeService.js'
import { createLocalProjectBuildCommand } from '../services/localProjectBuildService.js'
import {
  getProjectBuild,
  listProjectBuilds,
  recordJenkinsProjectBuild,
  recordLocalProjectBuild,
  refreshProjectBuild,
} from '../services/projectBuildService.js'
import {
  createRepository,
  updateRepositorySettings,
} from '../services/repositoryService.js'

const originalFetch = globalThis.fetch
const CLIENT_ID = 'project-build-client'

afterEach(() => {
  globalThis.fetch = originalFetch
})

function health() {
  return {
    ok: true,
    version: 15,
    config: {
      configured: true,
      platformBaseUrl: 'http://localhost:8787',
      projectKey: 'rjcloud',
      repoId: 'repo-1',
      repoPaths: {},
    },
    meegle: { available: true, authenticated: true },
    running: false,
    lastRun: null,
    pendingLogin: null,
    projectBuildCapabilities: {
      localBuildUpload: true,
      deviceType: true,
      buildStatusRead: true,
      projectCommandDiscovery: true,
      deviceAccountCredentials: true,
    },
  }
}

function fixture() {
  const db = createDatabase({ filename: ':memory:' })
  const vault = new CredentialVault('project-build-test-vault-key')
  const gitAccount = createAccount(db, vault, {
    platform: 'git',
    username: 'git-user',
    password: 'git-secret',
    label: 'Git',
  })
  const deviceAccount = createAccount(db, vault, {
    platform: 'device',
    username: 'admin',
    password: 'device-secret',
    label: '测试设备',
  })
  const repository = createRepository(db, {
    name: 'sme-main',
    url: 'https://git.example.com/sme/sme-main.git',
    branch: 'develop',
    localPath: '/tmp/sme-main',
    language: 'Vue 3 + Lua',
    accountId: gitAccount.id,
  })
  return { db, vault, deviceAccount, repository }
}

test('本地编译状态持久化并可在关闭后再次查看', () => {
  const { db, deviceAccount, repository } = fixture()
  try {
    recordFeishuAgentHeartbeat(db, {
      clientId: CLIENT_ID,
      clientName: '编译 Mac',
      health: health(),
    })
    updateRepositorySettings(db, repository.id, {
      localBuildCommand: 'make',
      deviceAccountId: deviceAccount.id,
      deviceType: 'AP',
      deviceUploadMethod: 'https',
      deviceAddress: 'https://192.168.1.10/upload',
      deviceUploadCommand: 'curl -f "$DEVICE_ADDRESS"',
    })
    const command = createLocalProjectBuildCommand(db, repository.id, CLIENT_ID)
    const build = recordLocalProjectBuild(db, {
      repoId: repository.id,
      clientId: CLIENT_ID,
      commandId: command.id,
    })
    assert.equal(build.status, 'queued')
    assert.equal(build.mode, 'local')

    completeFeishuAgentCommand(
      db,
      command.id,
      {
        result: {
          localBuild: {
            ok: true,
            repoId: repository.id,
            localPath: '/tmp/sme-main',
            deviceType: 'AP',
            uploadMethod: 'https',
            deviceAddress: 'https://192.168.1.10/upload',
            build: {
              command: 'make',
              exitCode: 0,
              timedOut: false,
              durationMs: 100,
              stdout: 'build ok',
              stderr: '',
            },
            upload: {
              command: 'curl -f "$DEVICE_ADDRESS"',
              exitCode: 0,
              timedOut: false,
              durationMs: 50,
              stdout: 'upload ok',
              stderr: '',
            },
            completedAt: '2026-12-04T00:00:00.000Z',
          },
        },
      },
      CLIENT_ID,
    )

    const builds = listProjectBuilds(db, repository.id)
    assert.equal(builds[0].status, 'success')
    assert.equal(builds[0].result?.localBuild?.deviceType, 'AP')
    const reopened = getProjectBuild(db, build.id)
    assert.equal(reopened.status, 'success')
    assert.equal(reopened.result?.localBuild?.upload?.stdout, 'upload ok')
  } finally {
    db.close()
  }
})

test('Jenkins 编译记录可再次刷新队列与构建结果', async () => {
  const { db, vault, repository } = fixture()
  try {
    const buildAccount = createAccount(db, vault, {
      platform: 'build',
      username: 'jenkins-user',
      password: 'jenkins-secret',
      label: 'Jenkins',
      serviceUrl: 'https://jenkins.example.com/job/PROJECT_A/',
    })
    const build = recordJenkinsProjectBuild(db, {
      repoId: repository.id,
      accountId: buildAccount.id,
      result: {
        ok: true,
        accountId: buildAccount.id,
        jobName: 'PROJECT_A',
        jobUrl: 'https://jenkins.example.com/job/PROJECT_A/',
        queueUrl: 'https://jenkins.example.com/queue/item/7/',
        triggeredAt: '2026-12-04T00:00:00.000Z',
        parameters: [],
      },
    })
    assert.equal(build.status, 'queued')

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname === '/queue/item/7/api/json') {
        return Response.json({
          executable: {
            number: 42,
            url: 'https://jenkins.example.com/job/PROJECT_A/42/',
          },
        })
      }
      if (url.pathname === '/job/PROJECT_A/42/api/json') {
        return Response.json({
          number: 42,
          url: 'https://jenkins.example.com/job/PROJECT_A/42/',
          building: false,
          result: 'SUCCESS',
          duration: 1250,
        })
      }
      return new Response('unexpected', { status: 500 })
    }) as typeof fetch

    const refreshed = await refreshProjectBuild(db, vault, build.id)
    assert.equal(refreshed.status, 'success')
    assert.equal(refreshed.result?.jenkins?.buildNumber, 42)
    assert.equal(refreshed.result?.jenkins?.durationMs, 1250)
    assert.match(refreshed.buildUrl ?? '', /\/job\/PROJECT_A\/42\/$/)
  } finally {
    db.close()
  }
})
