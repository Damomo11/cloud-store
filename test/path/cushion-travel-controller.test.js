'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createControllerFixture } = require('./cushion-travel-fixtures')

test('a confirmed cushion hop cancels old path control, clicks once, and Shift-dismounts', async () => {
  const f = createControllerFixture()

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.hops, 1)
  assert.equal(result.clicks, 1)
  assert.equal(result.dismounted, true)
  assert.equal(f.clicks(), 1)
  assert.equal(f.dismountCalls(), 0)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
  assert.deepEqual(f.pathfinderCalls, [['cancelNow', 'cushion-travel']])
  assert.ok(f.controls.some(([state, enabled]) => state === 'sneak' && enabled === true))
  assert.ok(f.controls.some(([state, enabled]) => state === 'sneak' && enabled === false))
})

test('a missing mount response times out through the late window and releases the lease', async () => {
  const f = createControllerFixture({
    mountTimeoutMs: 5,
    lateMountGraceMs: 5
  })
  f.bot.useOn = () => {}

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'CUSHION_MOUNT_TIMEOUT')
  assert.equal(result.hops, 0)
  assert.equal(result.clicks, 1)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
})

test('abort wakes an in-flight mount wait and still performs bounded cleanup', async () => {
  const f = createControllerFixture({
    mountTimeoutMs: 200,
    lateMountGraceMs: 200
  })
  f.bot.useOn = () => {
    setTimeout(() => f.controller.abort('mode disabled'), 5)
  }

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'CANCELLED')
  assert.equal(result.hops, 0)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
  assert.deepEqual(f.pathfinderCalls, [['cancelNow', 'cushion-travel']])
})

test('a disabled controller returns without acquiring pathfinder control', async () => {
  const f = createControllerFixture({ enabled: false })

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.outcome, 'disabled')
  assert.equal(result.hops, 0)
  assert.equal(result.clicks, 0)
  assert.equal(f.clicks(), 0)
  assert.deepEqual(f.pathfinderCalls, [])
})

test('no local candidate produces no click and no lease', async () => {
  const f = createControllerFixture()
  f.bot.entities = {}

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'NO_CANDIDATE')
  assert.equal(f.clicks(), 0)
  assert.equal(f.registry.leases.size, 0)
})
