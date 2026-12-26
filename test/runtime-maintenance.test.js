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

test('加载时合并默认值，不覆盖注释、显式值或旧配置文件', t => {
  const dir = directory(t)
  const file = path.join(dir, 'config.json')
  const original = '// 自定义\n{"server":{"host":"example.org","botName":"OldBot"},"timing":{"servux":{"perTickPackets":4}}}'
  fs.writeFileSync(file, original)
  const config = loadConfig(file)
  assert.equal(config.server.host, 'example.org')
  assert.equal(config.server.port, 25565)
  assert.equal(config.server.botName, undefined)
  assert.equal(config.timing.servux.perTickPackets, 4)
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.deepEqual(fs.readdirSync(dir), ['config.json'])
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
