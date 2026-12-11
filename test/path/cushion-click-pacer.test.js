'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { CushionClickPacer } = require('../../src/path/cushion-click-pacer')

function fakeClock (start = 1000) {
  const clock = {
    value: start,
    sleeps: [],
    now: () => clock.value,
    async sleep (ms) {
      clock.sleeps.push(ms)
      clock.value += ms
    }
  }
  return clock
}

test('cushion clicks are spaced by at least 50ms (20 TPS)', async () => {
  const clock = fakeClock()
  const pacer = new CushionClickPacer({
    intervalMs: 50,
    now: clock.now,
    sleep: clock.sleep
  })
  const sentAt = []

  await pacer.run(() => sentAt.push(clock.value))
  await pacer.run(() => sentAt.push(clock.value))
  await pacer.run(() => sentAt.push(clock.value))

  assert.equal(pacer.intervalMs, 50)
  assert.deepEqual(clock.sleeps, [50, 50])
  assert.deepEqual(sentAt, [1000, 1050, 1100])
})

test('intervals faster than 20 TPS are clamped to 50ms', () => {
  const pacer = new CushionClickPacer({ intervalMs: 49 })
  assert.equal(pacer.intervalMs, 50)
})

test('a rejected click still consumes the rate-limit slot', async () => {
  const clock = fakeClock()
  const pacer = new CushionClickPacer({
    intervalMs: 200,
    now: clock.now,
    sleep: clock.sleep
  })

  await assert.rejects(
    pacer.run(() => { throw new Error('socket closed') }),
    /socket closed/
  )
  let nextSentAt = null
  await pacer.run(() => { nextSentAt = clock.value })

  assert.equal(clock.sleeps[0], 200)
  assert.equal(nextSentAt, 1200)
})

test('concurrent callers are serialized without sharing another bot state', async () => {
  const clock = fakeClock()
  const firstPacer = new CushionClickPacer({
    intervalMs: 200,
    now: clock.now,
    sleep: clock.sleep
  })
  const secondPacer = new CushionClickPacer({
    intervalMs: 200,
    now: clock.now,
    sleep: clock.sleep
  })
  const events = []

  await Promise.all([
    firstPacer.run(async () => {
      events.push(['first-start', clock.value])
      await Promise.resolve()
      events.push(['first-end', clock.value])
    }),
    firstPacer.run(async () => {
      events.push(['first-second-start', clock.value])
      await Promise.resolve()
      events.push(['first-second-end', clock.value])
    }),
    secondPacer.run(() => {
      events.push(['second-start', clock.value])
    })
  ])

  assert.deepEqual(events, [
    ['first-start', 1000],
    ['second-start', 1000],
    ['first-end', 1000],
    ['first-second-start', 1200],
    ['first-second-end', 1200]
  ])
})

test('invalid intervals fall back to the enforced minimum', () => {
  assert.equal(new CushionClickPacer({ intervalMs: Number.NaN }).intervalMs, 50)
  assert.equal(new CushionClickPacer({ intervalMs: -1 }).intervalMs, 50)
  assert.equal(new CushionClickPacer({ intervalMs: Number.POSITIVE_INFINITY }).intervalMs, 50)
  assert.equal(new CushionClickPacer({ intervalMs: 1500 }).intervalMs, 1500)
})

test('the click callback must be a function and a bad callback does not poison later clicks', async () => {
  const clock = fakeClock()
  const pacer = new CushionClickPacer({ now: clock.now, sleep: clock.sleep })

  await assert.rejects(pacer.run(null), /must be a function/)
  let called = false
  await pacer.run(() => { called = true })
  assert.equal(called, true)
})
