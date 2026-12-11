// 进程级内存水位日志：每 timing.memStatsLogMs（默认 10 分钟）打一条 [mem] 行，
// 内容为 rss/heapUsed/external 与每只 bot 已加载的区块列数（viewDistance 生效与否的
// 直观指标：12 区块 ≈ (2·12+1)² = 625 列，收敛到 6 后 ≈ 169 列）。这台 8GB 小机器
// 与 bot_platform、桌面环境共住，bot 常年被 oomd 盯上——出事时要能从日志直接
// 看到"死前水位"，而不是只剩一个 ps 的总量。
const MB = 1024 * 1024

function formatBytesAsMb (value) {
  if (!Number.isFinite(value)) return '?'
  return `${Math.round(value / MB)}MB`
}

function formatMemStatsLine ({ memoryUsage, bots = [], now = new Date() } = {}) {
  const mu = memoryUsage || {}
  const parts = [
    `rss=${formatBytesAsMb(mu.rss)}`,
    `heapUsed=${formatBytesAsMb(mu.heapUsed)}`,
    `external=${formatBytesAsMb(mu.external)}`
  ]
  const botParts = (Array.isArray(bots) ? bots : [])
    .filter(entry => entry && entry.name != null)
    .map(entry => `${entry.name}=${entry.columns == null ? '?' : entry.columns}`)
  return `[mem] ${now.toISOString()} ${parts.join(' ')}${botParts.length ? ` bots: ${botParts.join(' ')}` : ''}`
}

function startMemStatsLog ({ intervalMs, getBotEntries, log = line => console.log(line) } = {}) {
  const interval = Number(intervalMs)
  // 0/负值/非数 = 关闭：不装定时器、也不打基线
  if (!Number.isFinite(interval) || interval <= 0) return { stop: () => {} }
  const emit = () => {
    let bots = []
    try {
      bots = getBotEntries?.() || []
    } catch {
      bots = [] // 采集失败不能拖死水位日志本身
    }
    log(formatMemStatsLine({ memoryUsage: process.memoryUsage(), bots }))
  }
  emit() // 启动先打一条基线，之后按间隔滚动
  const timer = setInterval(emit, interval)
  return { stop: () => clearInterval(timer) }
}

module.exports = { formatMemStatsLine, startMemStatsLog }
