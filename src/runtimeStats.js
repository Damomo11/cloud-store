'use strict'

const os = require('node:os')
const { monitorEventLoopDelay, performance } = require('node:perf_hooks')
const { isTraceEnabled, traceStandalone } = require('./traceLog')

function readHostCpu () {
  let totalMs = 0
  let idleMs = 0
  for (const { times } of os.cpus()) {
    totalMs += times.user + times.nice + times.sys + times.idle + times.irq
    idleMs += times.idle
  }
  return { totalMs, idleMs }
}

function startRuntimeStatsLog ({ intervalMs, getContext = () => ({}) } = {}) {
  if (!isTraceEnabled() || !Number.isFinite(intervalMs) || intervalMs <= 0) return { stop () {} }
  const interval = Math.min(2147483647, Math.max(1000, intervalMs))
  const delay = monitorEventLoopDelay({ resolution: 20 })
  const read = () => ({
    wallTime: new Date().toISOString(),
    monotonicMs: performance.now(),
    cpu: process.cpuUsage(),
    loop: performance.eventLoopUtilization(),
    host: readHostCpu()
  })
  let previous = read()
  delay.enable()
  const timer = setInterval(() => {
    const current = read()
    const windowMs = current.monotonicMs - previous.monotonicMs
    const cpuMs = (current.cpu.user - previous.cpu.user + current.cpu.system - previous.cpu.system) / 1000
    const hostTotal = current.host.totalMs - previous.host.totalMs
    const hostIdle = current.host.idleMs - previous.host.idleMs
    const loop = performance.eventLoopUtilization(current.loop, previous.loop)
    const { rss, heapUsed } = process.memoryUsage()
    const sample = {
      pid: process.pid,
      startedAt: previous.wallTime,
      windowMs: Math.round(windowMs),
      timerOverrunMs: Math.max(0, Math.round(windowMs - interval)),
      processCpuPercent: windowMs > 0 ? Math.round(cpuMs / windowMs * 100) : null,
      hostCpuPercent: hostTotal > 0 && hostIdle >= 0 && hostIdle <= hostTotal ? Math.round((hostTotal - hostIdle) / hostTotal * 100) : null,
      eventLoopUtilizationPercent: Math.round(loop.utilization * 100),
      eventLoopDelayP95Ms: delay.count ? Math.round(delay.percentile(95) / 1e6) : null,
      eventLoopDelayMaxMs: delay.count ? Math.round(delay.max / 1e6) : null,
      rssMiB: Math.round(rss / 2 ** 20),
      heapUsedMiB: Math.round(heapUsed / 2 ** 20)
    }
    previous = current
    delay.reset()
    let context
    try { context = getContext() } catch { context = {} }
    traceStandalone('runtime', 'process', 'runtime_sample', { ...context, ...sample })
  }, interval)
  timer.unref()

  return { stop () { clearInterval(timer); delay.disable() } }
}

module.exports = { startRuntimeStatsLog }
