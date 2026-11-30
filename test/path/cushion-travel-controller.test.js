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

test('continuous confirmed hops re-plan locally until the target is reached', async () => {
  const f = createControllerFixture()

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 128,
    arrivalRadius: 2
  })

  assert.equal(result.outcome, 'arrived')
  assert.equal(result.reason, '')
  assert.equal(result.hops, 3)
  assert.equal(result.clicks, 3)
  assert.deepEqual(
    f.controls.filter(([state, enabled]) => state === 'sneak' && enabled === true).length,
    1
  )
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
})

test('the configured hop limit stops an unfinished route and still dismounts', async () => {
  const f = createControllerFixture()

  const result = await f.controller.approach({
    target: { x: 60, y: 64, z: 0 },
    maxHops: 2,
    arrivalRadius: 2
  })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'HOP_LIMIT')
  assert.equal(result.hops, 2)
  assert.equal(result.clicks, 2)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
})

test('each hop reads the latest entity snapshot instead of the original route map', async () => {
  const f = createControllerFixture()
  f.bot.entities = {
    1: { id: 1, name: 'cushion', position: { x: 4, y: 64, z: 0 } }
  }
  const originalUseOn = f.bot.useOn
  f.bot.useOn = entity => {
    originalUseOn(entity)
    if (entity.id !== 1) return
    f.bot.entities[2] = { id: 2, name: 'cushion', position: { x: 8, y: 64, z: 0 } }
    f.bot.entities[3] = { id: 3, name: 'cushion', position: { x: 12, y: 64, z: 0 } }
  }

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 128
  })

  assert.equal(result.outcome, 'arrived')
  assert.equal(result.hops, 3)
  assert.equal(f.clicks(), 3)
})

test('the next hop waits until the server updates the bot landing position', async () => {
  const f = createControllerFixture()
  f.bot.useOn = entity => {
    f.bot.vehicle = entity
    f.bot.emit('mount')
    setTimeout(() => {
      f.bot.entity.position = { x: entity.position.x, y: entity.position.y, z: entity.position.z }
    }, 10)
  }

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.hops, 1)
  assert.equal(result.outcome, 'exhausted')
  assert.equal(f.bot.vehicle, null)
})

test('a mounted vehicle without a landing position update stops the route', async () => {
  const f = createControllerFixture({ landingTimeoutMs: 5 })
  f.bot.useOn = entity => {
    f.bot.vehicle = entity
    f.bot.emit('mount')
  }

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 2
  })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'CUSHION_LANDING_TIMEOUT')
  assert.equal(result.hops, 0)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
})

test('a route with no distance-improving cushion sends no clicks', async () => {
  const f = createControllerFixture()
  f.bot.entities = {
    1: { id: 1, name: 'cushion', position: { x: 0, y: 65, z: 0 } }
  }

  const result = await f.controller.approach({
    target: { x: 0, y: 64, z: 5 },
    maxHops: 128
  })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'NO_CANDIDATE')
  assert.equal(f.clicks(), 0)
})
