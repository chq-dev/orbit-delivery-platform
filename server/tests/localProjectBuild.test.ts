import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createDatabase } from '../db/database.js'
import { AppError } from '../domain/errors.js'
import { CredentialVault } from '../security/vault.js'
import { createAccount, deleteAccount } from '../services/accountService.js'
import {
  completeFeishuAgentCommand,
  getFeishuAgentCommandForOwner,
  recordFeishuAgentHeartbeat,
} from '../services/feishuAgentBridgeService.js'
import { resolveLocalProjectBuildCommands } from '../services/localProjectBuildCommands.js'
import { createLocalProjectBuildCommand } from '../services/localProjectBuildService.js'
import { executeLocalProjectBuild } from '../services/localProjectBuildExecutor.js'
import { parseLocalProjectBuildPayload } from '../services/localProjectBuildPayload.js'
import {
  createRepository,
  updateRepositorySettings,
} from '../services/repositoryService.js'

const CLIENT_ID = 'local-build-client'

function health(localBuildUpload = true) {
  return {
    ok: true,
    version: localBuildUpload ? 15 : 10,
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
      localBuildUpload,
      deviceType: localBuildUpload,
      buildStatusRead: localBuildUpload,
      projectCommandDiscovery: localBuildUpload,
      deviceAccountCredentials: localBuildUpload,
    },
  }
}

function fixture() {
  const db = createDatabase({ filename: ':memory:' })
  const vault = new CredentialVault('local-project-build-test-vault-key')
  const account = createAccount(db, vault, {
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
    accountId: account.id,
  })
  return { db, vault, deviceAccount, repository }
}

test('本地编译命令携带仓库编译与设备上传配置下发代理', () => {
  const { db, repository, deviceAccount } = fixture()
  try {
    recordFeishuAgentHeartbeat(db, {
      clientId: CLIENT_ID,
      clientName: '编译 Mac',
      machineName: 'build-mac',
      health: health(true),
    })
    updateRepositorySettings(db, repository.id, {
      localBuildCommand: 'npm run build',
      deviceAccountId: deviceAccount.id,
      deviceType: 'AC',
      deviceUploadMethod: 'https',
      deviceAddress: 'https://192.168.1.10/upload',
      deviceUploadCommand: 'curl -f -F file=@dist/fw.bin "$DEVICE_ADDRESS"',
    })

    const command = createLocalProjectBuildCommand(
      db,
      repository.id,
      CLIENT_ID,
    )
    assert.equal(command.type, 'local_build_upload')
    assert.equal(command.clientId, CLIENT_ID)
    assert.deepEqual(command.payload, {
      repoId: repository.id,
      localPath: '/tmp/sme-main',
      buildCommand: 'npm run build',
      deviceAccountId: deviceAccount.id,
      deviceType: 'AC',
      uploadMethod: 'https',
      deviceAddress: 'https://192.168.1.10/upload',
      uploadCommand: 'curl -f -F file=@dist/fw.bin "$DEVICE_ADDRESS"',
    })
    assert.equal(getFeishuAgentCommandForOwner(db, command.id, '').id, command.id)
  } finally {
    db.close()
  }
})

test('仓库关联的设备账号禁止直接删除', () => {
  const { db, repository, deviceAccount } = fixture()
  try {
    updateRepositorySettings(db, repository.id, {
      deviceAccountId: deviceAccount.id,
    })
    assert.throws(
      () => deleteAccount(db, deviceAccount.id),
      (error: unknown) =>
        error instanceof AppError && error.statusCode === 409 && /设备账号/.test(error.message),
    )
  } finally {
    db.close()
  }
})

test('设备账号密码只在下发给代理时解密且不写入命令表', () => {
  const { db, vault, repository, deviceAccount } = fixture()
  try {
    recordFeishuAgentHeartbeat(db, {
      clientId: CLIENT_ID,
      clientName: '编译 Mac',
      machineName: 'build-mac',
      health: health(true),
    })
    updateRepositorySettings(db, repository.id, {
      localBuildCommand: 'make',
      deviceAccountId: deviceAccount.id,
      deviceType: 'AP',
      deviceUploadMethod: 'https',
      deviceAddress: 'https://192.168.1.10:2443',
      deviceUploadCommand: 'curl -f "$DEVICE_ADDRESS"',
    })
    const command = createLocalProjectBuildCommand(db, repository.id, CLIENT_ID)
    const heartbeat = recordFeishuAgentHeartbeat(
      db,
      {
        clientId: CLIENT_ID,
        clientName: '编译 Mac',
        machineName: 'build-mac',
        health: health(true),
      },
      vault,
    )
    const claimed = heartbeat.commands.find((entry) => entry.id === command.id)
    assert.deepEqual(
      (claimed?.payload as { deviceSpec?: unknown } | undefined)?.deviceSpec,
      {
        accountId: deviceAccount.id,
        username: 'admin',
        password: 'device-secret',
      },
    )
    const stored = db
      .prepare('SELECT payload_json FROM feishu_agent_commands WHERE id = ?')
      .get(command.id) as { payload_json: string }
    assert.doesNotMatch(stored.payload_json, /device-secret/)
    assert.match(stored.payload_json, new RegExp(deviceAccount.id))
  } finally {
    db.close()
  }
})

test('本地编译拒绝缺少配置或旧版执行客户端', () => {
  const { db, repository, deviceAccount } = fixture()
  try {
    recordFeishuAgentHeartbeat(db, {
      clientId: CLIENT_ID,
      clientName: '编译 Mac',
      machineName: 'build-mac',
      health: health(true),
    })
    assert.throws(
      () => createLocalProjectBuildCommand(db, repository.id, CLIENT_ID),
      (error: unknown) =>
        error instanceof AppError &&
        error.statusCode === 422 &&
        /设备地址/.test(error.message),
    )

    updateRepositorySettings(db, repository.id, {
      deviceType: 'SWITCH',
      deviceUploadMethod: 'ssh',
      deviceAddress: 'admin@192.168.1.10',
    })
    assert.throws(
      () => createLocalProjectBuildCommand(db, repository.id, CLIENT_ID),
      (error: unknown) =>
        error instanceof AppError &&
        error.statusCode === 422 &&
        /设备账号/.test(error.message),
    )
    updateRepositorySettings(db, repository.id, { deviceAccountId: deviceAccount.id })
    recordFeishuAgentHeartbeat(db, {
      clientId: CLIENT_ID,
      clientName: '编译 Mac',
      machineName: 'build-mac',
      health: health(false),
    })
    assert.throws(
      () => createLocalProjectBuildCommand(db, repository.id, CLIENT_ID),
      (error: unknown) =>
        error instanceof AppError &&
        error.statusCode === 422 &&
        /版本过旧/.test(error.message),
    )

    recordFeishuAgentHeartbeat(db, {
      clientId: CLIENT_ID,
      clientName: '编译 Mac',
      machineName: 'build-mac',
      health: {
        ...health(true),
        projectBuildCapabilities: { localBuildUpload: true },
      },
    })
    assert.throws(
      () => createLocalProjectBuildCommand(db, repository.id, CLIENT_ID),
      (error: unknown) =>
        error instanceof AppError &&
        error.statusCode === 422 &&
        /版本过旧/.test(error.message),
    )
  } finally {
    db.close()
  }
})

test('本地编译失败结果会将代理命令标记为失败并保留日志', () => {
  const { db, repository, deviceAccount } = fixture()
  try {
    recordFeishuAgentHeartbeat(db, {
      clientId: CLIENT_ID,
      clientName: '编译 Mac',
      machineName: 'build-mac',
      health: health(true),
    })
    updateRepositorySettings(db, repository.id, {
      localBuildCommand: 'make',
      deviceAccountId: deviceAccount.id,
      deviceType: 'SWITCH',
      deviceUploadMethod: 'ssh',
      deviceAddress: 'admin@192.168.1.10',
      deviceUploadCommand: 'scp dist/fw.bin "$DEVICE_ADDRESS:/tmp/"',
    })
    const command = createLocalProjectBuildCommand(db, repository.id, CLIENT_ID)
    const completed = completeFeishuAgentCommand(
      db,
      command.id,
      {
        result: {
          localBuild: {
            ok: false,
            repoId: repository.id,
            localPath: '/tmp/sme-main',
            deviceType: 'SWITCH',
            uploadMethod: 'ssh',
            deviceAddress: 'admin@192.168.1.10',
            build: {
              command: 'make',
              exitCode: 2,
              timedOut: false,
              durationMs: 30,
              stdout: '',
              stderr: 'compile error',
            },
            error: '本地编译失败（退出码 2）',
            completedAt: '2026-12-04T00:00:00.000Z',
          },
        },
      },
      CLIENT_ID,
    )
    assert.equal(completed.status, 'failed')
    assert.match(completed.error ?? '', /本地编译失败/)
    assert.equal(
      (completed.result as { localBuild: { build: { stderr: string } } }).localBuild.build
        .stderr,
      'compile error',
    )
  } finally {
    db.close()
  }
})

test('HTTPS 设备地址必须是合法 URL，SSH 地址支持 user@host', () => {
  assert.throws(
    () =>
      parseLocalProjectBuildPayload({
        repoId: 'repo-1',
        localPath: '/tmp/repo',
        buildCommand: 'make',
        deviceType: 'AP',
        uploadMethod: 'https',
        deviceAddress: '192.168.1.1/upload',
        uploadCommand: 'curl -f "$DEVICE_ADDRESS"',
      }),
    (error: unknown) => error instanceof AppError && error.statusCode === 422,
  )
  assert.throws(
    () =>
      parseLocalProjectBuildPayload({
        repoId: 'repo-1',
        localPath: '/tmp/repo',
        buildCommand: 'make',
        deviceType: 'AP',
        uploadMethod: 'https',
        deviceAddress: 'http://192.168.1.1/upload',
        uploadCommand: 'curl -f "$DEVICE_ADDRESS"',
      }),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 422 && /HTTPS/.test(error.message),
  )
  assert.throws(
    () =>
      parseLocalProjectBuildPayload({
        repoId: 'repo-1',
        localPath: '/tmp/repo',
        buildCommand: 'make',
        uploadMethod: 'ssh',
        deviceAddress: 'admin@192.168.1.1',
        uploadCommand: 'scp dist/fw.bin "$DEVICE_ADDRESS:/tmp/"',
      }),
    (error: unknown) =>
      error instanceof AppError && error.statusCode === 422 && /设备类型/.test(error.message),
  )
  assert.equal(
    parseLocalProjectBuildPayload({
      repoId: 'repo-1',
      localPath: '/tmp/repo',
      buildCommand: 'make',
      deviceType: 'SWITCH',
      uploadMethod: 'ssh',
      deviceAddress: 'admin@192.168.1.1',
      uploadCommand: 'scp dist/fw.bin "$DEVICE_ADDRESS:/tmp/"',
    }).deviceType,
    'SWITCH',
  )
  assert.equal(
    parseLocalProjectBuildPayload({
      repoId: 'repo-1',
      localPath: '/tmp/repo',
      deviceType: 'AC',
      uploadMethod: 'https',
      deviceAddress: '10.52.41.20:4443',
    }).deviceAddress,
    '10.52.41.20:4443',
  )
})

test('项目命令从 lua/tools/package.json 解析并覆盖上传地址', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-project-commands-'))
  try {
    mkdirSync(join(directory, 'lua', 'tools'), { recursive: true })
    writeFileSync(
      join(directory, 'lua', 'tools', 'package.json'),
      JSON.stringify({
        scripts: {
          'tar:ac': 'node scripts/pack.js --product=AC',
          myac: 'node scripts/update.js --ip 10.52.41.20 --port 4443 --password sme123.. --https --product=AC',
          myacweb: 'node scripts/update.js --ip 10.52.41.20 --port 4443 --password sme123.. --https --type=WEB --file=../../AC.gz',
        },
      }),
    )

    const plan = resolveLocalProjectBuildCommands({
      localPath: directory,
      deviceType: 'AC',
      uploadMethod: 'https',
      deviceAddress: '192.168.10.20:8443',
    })

    assert.equal(plan.source, 'project')
    assert.deepEqual(plan.scopes, ['lua'])
    assert.equal(plan.buildCommand, '(cd lua/tools && yarn tar:ac)')
    assert.equal(
      plan.uploadCommand,
      'cd lua/tools && yarn --silent myac --ip "$DEVICE_IP" --port "$DEVICE_PORT" --https',
    )
    assert.deepEqual(plan.env, {
      DEVICE_IP: '192.168.10.20',
      DEVICE_PORT: '8443',
    })

    const accountPlan = resolveLocalProjectBuildCommands({
      localPath: directory,
      deviceType: 'AC',
      uploadMethod: 'https',
      deviceAddress: '192.168.10.20:8443',
      deviceUsername: 'orbit-admin',
      devicePassword: 'account-secret',
    })
    assert.equal(
      accountPlan.uploadCommand,
      'cd lua/tools && yarn --silent myac --ip "$DEVICE_IP" --port "$DEVICE_PORT" --username "$DEVICE_USERNAME" --password "$DEVICE_PASSWORD" --https',
    )
    assert.doesNotMatch(accountPlan.uploadCommand, /account-secret/)
    assert.equal(accountPlan.env.DEVICE_USERNAME, 'orbit-admin')
    assert.equal(accountPlan.env.DEVICE_PASSWORD, 'account-secret')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('检测到 Web 改动时只执行 web 构建和对应 Web 上传脚本', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-project-web-commands-'))
  try {
    mkdirSync(join(directory, 'web', 'src'), { recursive: true })
    mkdirSync(join(directory, 'lua', 'tools'), { recursive: true })
    writeFileSync(
      join(directory, 'web', 'package.json'),
      JSON.stringify({ scripts: { build: 'vite build' } }),
    )
    writeFileSync(
      join(directory, 'lua', 'tools', 'package.json'),
      JSON.stringify({
        scripts: {
          myacweb: 'node scripts/update.js --ip 10.52.41.20 --port 4443 --password sme123.. --https --type=WEB --file=../../AC.gz',
        },
      }),
    )
    writeFileSync(join(directory, 'web', 'src', 'main.ts'), 'export const value = 1\n')
    assert.equal(spawnSync('git', ['-C', directory, 'init', '-q']).status, 0)
    assert.equal(spawnSync('git', ['-C', directory, 'add', '.']).status, 0)
    assert.equal(
      spawnSync('git', [
        '-C',
        directory,
        '-c',
        'user.name=Orbit Test',
        '-c',
        'user.email=orbit@example.com',
        'commit',
        '-qm',
        'fixture',
      ]).status,
      0,
    )
    writeFileSync(join(directory, 'web', 'src', 'main.ts'), 'export const value = 2\n')

    const plan = resolveLocalProjectBuildCommands({
      localPath: directory,
      deviceType: 'AC',
      uploadMethod: 'https',
      deviceAddress: 'https://192.168.10.20:8443/upload',
    })

    assert.deepEqual(plan.scopes, ['web'])
    assert.equal(plan.buildCommand, '(cd web && yarn build)')
    assert.equal(
      plan.uploadCommand,
      'cd lua/tools && yarn --silent myacweb --ip "$DEVICE_IP" --port "$DEVICE_PORT" --https',
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('同时构建 Web 与 Lua 时每个子项目使用独立工作目录', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-project-mixed-commands-'))
  try {
    mkdirSync(join(directory, 'web'), { recursive: true })
    mkdirSync(join(directory, 'lua', 'tools'), { recursive: true })
    writeFileSync(
      join(directory, 'web', 'package.json'),
      JSON.stringify({ scripts: { build: 'vite build' } }),
    )
    writeFileSync(
      join(directory, 'lua', 'tools', 'package.json'),
      JSON.stringify({
        scripts: {
          'tar:ac': 'node scripts/pack.js --product=AC',
          myac: 'node scripts/update.js --product=AC',
          myacweb: 'node scripts/update.js --type=WEB --file=../../AC.gz',
        },
      }),
    )

    const plan = resolveLocalProjectBuildCommands({
      localPath: directory,
      deviceType: 'AC',
      uploadMethod: 'https',
      deviceAddress: '10.52.41.20:4443',
    })

    assert.deepEqual(plan.scopes, ['web', 'lua'])
    assert.equal(
      plan.buildCommand,
      '(cd web && yarn build) && (cd lua/tools && yarn tar:ac)',
    )
    assert.equal(
      plan.uploadCommand,
      'cd lua/tools && yarn --silent myacweb --ip "$DEVICE_IP" --port "$DEVICE_PORT" --https && yarn --silent myac --ip "$DEVICE_IP" --port "$DEVICE_PORT" --https',
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('本地编译执行器直接调用 yarn 上传脚本并追加设备参数', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-yarn-upload-'))
  try {
    mkdirSync(join(directory, 'lua', 'tools'), { recursive: true })
    writeFileSync(
      join(directory, 'lua', 'tools', 'package.json'),
      JSON.stringify({
        packageManager: 'yarn@1.22.22',
        scripts: {
          'tar:ac': 'node build.js',
          myac: 'node upload.js --ip 10.0.0.1 --port 1 --username old --password old',
        },
      }),
    )
    writeFileSync(
      join(directory, 'lua', 'tools', 'build.js'),
      "require('node:fs').writeFileSync('built.txt', 'ok')\n",
    )
    writeFileSync(
      join(directory, 'lua', 'tools', 'upload.js'),
      "require('node:fs').writeFileSync('../../upload-args.json', JSON.stringify(process.argv.slice(2)))\n",
    )

    const result = await executeLocalProjectBuild(
      {
        repoId: 'repo-yarn',
        localPath: directory,
        deviceType: 'AC',
        uploadMethod: 'https',
        deviceAddress: 'https://192.168.10.20:8443',
        deviceSpec: {
          accountId: 'device-account',
          username: 'orbit-admin',
          password: 'account-secret',
        },
      },
      { buildTimeoutMs: 10_000, uploadTimeoutMs: 10_000 },
    )

    assert.equal(result.ok, true)
    assert.equal(result.build.command, '(cd lua/tools && yarn tar:ac)')
    assert.equal(
      result.upload?.command,
      'cd lua/tools && yarn --silent myac --ip "$DEVICE_IP" --port "$DEVICE_PORT" --username "$DEVICE_USERNAME" --password "$DEVICE_PASSWORD" --https',
    )
    assert.doesNotMatch(result.upload?.command ?? '', /account-secret/)
    assert.deepEqual(JSON.parse(readFileSync(join(directory, 'upload-args.json'), 'utf8')), [
      '--ip',
      '10.0.0.1',
      '--port',
      '1',
      '--username',
      'old',
      '--password',
      'old',
      '--ip',
      '192.168.10.20',
      '--port',
      '8443',
      '--username',
      'orbit-admin',
      '--password',
      'account-secret',
      '--https',
    ])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('版本 28 数据库升级后保留仓库并补上本地编译与上传字段', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-local-build-migration-'))
  const filename = join(directory, 'orbit.db')
  try {
    const db = createDatabase({ filename })
    db.exec('DROP TABLE feishu_agent_commands')
    db.exec(`
      CREATE TABLE feishu_agent_commands (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL DEFAULT '',
        client_id TEXT NOT NULL DEFAULT 'primary',
        command_type TEXT NOT NULL CHECK (command_type IN ('login_start', 'feishu_mcp_login_start', 'sync', 'rotate_token', 'configure_repo_paths', 'delivery_start', 'build_job_read', 'build_trigger')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
        payload_json TEXT,
        result_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        claimed_at TEXT,
        completed_at TEXT
      )
    `)
    db.pragma('user_version = 28')
    db.close()

    const upgraded = createDatabase({ filename })
    const commandSql = (
      upgraded
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'feishu_agent_commands'")
        .get() as { sql: string }
    ).sql
    assert.match(commandSql, /local_build_upload/)
    const columns = upgraded.pragma('table_info(repositories)') as { name: string }[]
    assert.ok(columns.some((column) => column.name === 'local_build_command'))
    assert.ok(columns.some((column) => column.name === 'device_account_id'))
    assert.ok(columns.some((column) => column.name === 'device_type'))
    assert.ok(columns.some((column) => column.name === 'device_upload_method'))
    assert.ok(columns.some((column) => column.name === 'device_address'))
    assert.ok(columns.some((column) => column.name === 'device_upload_command'))
    upgraded.close()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('本地编译执行器按顺序运行编译与设备上传并返回真实日志', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-local-build-executor-'))
  try {
    const result = await executeLocalProjectBuild(
      {
        repoId: 'repo-1',
        localPath: directory,
        buildCommand: 'printf built > build.txt && printf build-log',
        deviceType: 'AP',
        uploadMethod: 'https',
        deviceAddress: 'https://192.168.1.10/upload',
        uploadCommand: 'test -f build.txt && printf "$DEVICE_TYPE:$DEVICE_UPLOAD_METHOD:$DEVICE_ADDRESS" > upload.txt',
      },
      { buildTimeoutMs: 5_000, uploadTimeoutMs: 5_000 },
    )
    assert.equal(result.ok, true)
    assert.equal(result.build.exitCode, 0)
    assert.equal(result.build.stdout, 'build-log')
    assert.equal(result.upload?.exitCode, 0)
    assert.equal(
      readFileSync(join(directory, 'upload.txt'), 'utf8'),
      'AP:https:https://192.168.1.10/upload',
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
