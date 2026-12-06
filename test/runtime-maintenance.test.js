const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { loadConfig } = require('../src/config')
const NetworkTime = require('../src/networkTime')
const { configureTraceLog, startTrace, traceFileFor } = require('../src/traceLog')

function directory (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-maintenance-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('配置替换失败时旧文件完整，成功升级保留自定义值、权限与备份', t => {
  const dir = directory(t)
  const file = path.join(dir, 'config.json')
  const original = '{"server":{"botName":"MuyuTest"}}'
  fs.writeFileSync(file, original, { mode: 0o600 })
  const mock = t.mock.method(fs, 'renameSync', () => { throw new Error('模拟替换失败') })
  assert.throws(() => loadConfig(file, { autoUpdate: true }), /替换失败/)
  mock.mock.restore()
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.ok(!fs.readdirSync(dir).some(name => name.endsWith('.tmp')))
  loadConfig(file, { autoUpdate: true })
  assert.equal(loadConfig(file).server.botName, 'MuyuTest')
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(name => name.includes('.bak-'))), 'utf8'), original)
})

test('持续运行跨日后清理过期日志，保留当前诊断和其他文件', t => {
  const dir = directory(t)
  const day = new Date(2026, 0, 10, 12)
  t.mock.timers.enable({ apis: ['Date'], now: day.getTime() })
  configureTraceLog({ directory: dir, enabled: true, retentionDays: 2 })
  t.after(() => configureTraceLog({ enabled: false }))
  const first = traceFileFor()
  startTrace({ kind: 'withdraw' })
  fs.writeFileSync(path.join(dir, 'other.log'), 'keep')
  t.mock.timers.tick(3 * 86400000)
  startTrace({ kind: 'withdraw' })
  assert.equal(fs.existsSync(first), false)
  assert.equal(JSON.parse(fs.readFileSync(traceFileFor(), 'utf8')).event, 'trace_start')
  assert.equal(fs.readFileSync(path.join(dir, 'other.log'), 'utf8'), 'keep')
})

test('离线保存的网络时钟可读出采样年龄，恢复联网后切回实时样本', async () => {
  const clock = new NetworkTime({ sources: ['local'], loadPersisted: () => ({ lastSyncedAt: Date.now() - 86400000, offsetMs: 12 }) })
  assert.equal(clock.status().sampleState, 'cached')
  assert.ok(clock.status().sampleAgeMs >= 86400000)
  clock.query = async () => ({ receivedAt: Date.now(), networkNow: Date.now() })
  assert.equal((await clock.sync()).sampleState, 'synced')
  clock.query = async () => { throw new Error('offline') }
  await assert.rejects(clock.sync(), /offline/)
  assert.equal(clock.status().sampleState, 'cached')
  assert.equal(clock.status().trusted, true)
})
