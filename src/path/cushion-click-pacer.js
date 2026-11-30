'use strict'

const { sleep: defaultSleep } = require('../utils')

class CushionClickPacer {
  constructor ({ intervalMs = 200, now = Date.now, sleep = defaultSleep } = {}) {
    const configured = Number(intervalMs)
    this.intervalMs = Number.isFinite(configured)
      ? Math.max(200, configured)
      : 200
    this.now = now
    this.sleep = sleep
    this.lastClickAt = null
    this.tail = Promise.resolve()
  }

  async run (fn) {
    if (typeof fn !== 'function') throw new TypeError('cushion click must be a function')
    const previous = this.tail
    const current = previous.then(() => this.execute(fn))
    this.tail = current.catch(() => {})
    return current
  }

  async execute (fn) {
    if (this.lastClickAt !== null) {
      const elapsed = this.now() - this.lastClickAt
      const waitMs = Math.max(0, this.intervalMs - elapsed)
      if (waitMs > 0) await this.sleep(waitMs)
    }
    const sentAt = this.now()
    this.lastClickAt = sentAt
    return fn(sentAt)
  }
}

module.exports = { CushionClickPacer }
