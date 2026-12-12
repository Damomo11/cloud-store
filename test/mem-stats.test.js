const test = require('node:test')
const assert = require('node:assert/strict')
const { formatMemStatsLine, startMemStatsLog } = require('../src/memStats')

// [mem] 内存水位日志（src/memStats.js）的单元测试：
// 机器只有 8GB 且与 bot_platform 共住，bot 常年被 oomd 盯上，水位行是事后
// 排障的主要证据——格式错了或定时器失控都会让它失去意义。

const MB = 1024 * 1024

test('formatMemStatsLine 输出时间戳、水位与每只 bot 区块列数', () => {
  const line = formatMemStatsLine({
    memoryUsage: { rss: 1500 * MB, heapUsed: 400 * MB, external: 60 * MB },
    bots: [{ name: 'XMCBot01', columns: 169 }, { name: 'MuyuBot', columns: null }],
    now: new Date('2026-12-12T00:00:00.000Z')
  })
  assert.equal(line, '[mem] 2026-12-12T00:00:00.000Z rss=1500MB heapUsed=400MB external=60MB bots: XMCBot01=169 MuyuBot=?')
})

test('formatMemStatsLine 对缺失字段与无 bot 的情况兜底', () => {
  const line = formatMemStatsLine({ memoryUsage: {}, bots: [], now: new Date('2026-12-12T00:00:00.000Z') })
  assert.equal(line, '[mem] 2026-12-12T00:00:00.000Z rss=? heapUsed=? external=?')
  assert.doesNotThrow(() => formatMemStatsLine())
})

test('startMemStatsLog 启动先打基线，stop 后不再输出，0/负值直接停用', async () => {
  const lines = []
  const handle = startMemStatsLog({
    intervalMs: 600000,
    getBotEntries: () => [{ name: 'BotA', columns: 4 }],
    log: line => lines.push(line)
  })
  assert.equal(lines.length, 1, '启动基线')
  assert.match(lines[0], /BotA=4/)
  handle.stop()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(lines.length, 1, 'stop 后无新增')
  for (const intervalMs of [0, -1, NaN]) {
    const off = startMemStatsLog({ intervalMs, getBotEntries: () => [], log: line => lines.push(line) })
    assert.equal(lines.length, 1, `intervalMs=${intervalMs} 应直接停用`)
    off.stop()
  }
})

test('startMemStatsLog 采集函数抛错不拖死水位日志', async () => {
  const lines = []
  const handle = startMemStatsLog({
    intervalMs: 600000,
    getBotEntries: () => { throw new Error('boom') },
    log: line => lines.push(line)
  })
  assert.equal(lines.length, 1)
  assert.doesNotMatch(lines[0], /bots:/)
  handle.stop()
})
