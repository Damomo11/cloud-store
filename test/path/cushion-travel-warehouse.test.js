'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Warehouse = require('../../src/warehouse')
const { DEFAULT_CONFIG } = require('../../src/config')
const { CushionLeaseRegistry } = require('../../src/path/cushion-lease-registry')

function createFixture (cushionLeaseRegistry = null) {
  const config = structuredClone(DEFAULT_CONFIG)
  const bot = {
    username: 'BotA',
    entity: { position: { x: 0, y: 64, z: 0 } },
    vehicle: null,
    useOn: () => {}
  }
  const pathCalls = []
  const warehouse = new Warehouse(bot, {}, {}, config, null, null, cushionLeaseRegistry)
  warehouse.setupMovements = () => {}
  warehouse.getStandPositionsAround = () => [{ x: 11, y: 64, z: 0 }]
  warehouse.gotoGoalWithRecovery = async goal => {
    pathCalls.push({ x: goal.x, y: goal.y, z: goal.z })
  }
  bot.pathfinder = {}
  return { bot, config, pathCalls, warehouse }
}

test('path mode keeps the original gotoNear stand and pathfinder flow', async () => {
  const f = createFixture()
  let cushionCalls = 0
  f.warehouse.cushionTravel = {
    approach: async () => { cushionCalls++ },
    abort: () => {}
  }

  f.warehouse.setCushionMovementEnabled(false)
  await f.warehouse.gotoNear(10, 64, 0)

  assert.equal(cushionCalls, 0)
  assert.deepEqual(f.pathCalls, [{ x: 11, y: 64, z: 0 }])
})

test('cushion mode attempts one confirmed hop then uses pathfinder from the real landing point', async () => {
  const f = createFixture()
  f.warehouse.setCushionMovementEnabled(true)
  const calls = []
  f.warehouse.cushionTravel = {
    approach: async options => {
      calls.push(options)
      f.bot.entity.position = { x: 4, y: 64, z: 0 }
      return { outcome: 'exhausted', dismounted: true }
    },
    abort: () => {}
  }

  await f.warehouse.gotoNear(10, 64, 0)

  assert.deepEqual(calls, [{
    target: { x: 10, y: 64, z: 0 },
    maxHops: f.config.travel.cushion.maxHops,
    arrivalRadius: 2
  }])
  assert.deepEqual(f.pathCalls, [{ x: 11, y: 64, z: 0 }])
})

test('cushion arrival skips pathfinder only after the controller returns dismounted', async () => {
  const f = createFixture()
  f.warehouse.setCushionMovementEnabled(true)
  f.warehouse.cushionTravel = {
    approach: async () => {
      f.bot.entity.position = { x: 10, y: 64, z: 0 }
      return { outcome: 'arrived', dismounted: true }
    },
    abort: () => {}
  }

  await f.warehouse.gotoNear(10, 64, 0)

  assert.deepEqual(f.pathCalls, [])
})

test('a remaining cushion vehicle blocks fallback pathfinder', async () => {
  const f = createFixture()
  f.warehouse.setCushionMovementEnabled(true)
  f.warehouse.cushionTravel = {
    approach: async () => {
      f.bot.vehicle = { id: 1, name: 'cushion' }
      return { outcome: 'exhausted', dismounted: false }
    },
    abort: () => {}
  }

  await assert.rejects(
    f.warehouse.gotoNear(10, 64, 0),
    error => error.code === 'CUSHION_DISMOUNT_FAILED'
  )
  assert.deepEqual(f.pathCalls, [])
})

test('turning cushion mode off aborts active cushion travel', () => {
  const f = createFixture()
  f.warehouse.setCushionMovementEnabled(true)
  const reasons = []
  f.warehouse.cushionTravel = { approach: async () => {}, abort: reason => reasons.push(reason) }

  f.warehouse.setCushionMovementEnabled(false)

  assert.deepEqual(reasons, ['mode disabled'])
})

test('warehouse uses the task-pool lease registry when cushion mode is enabled', () => {
  const registry = new CushionLeaseRegistry()
  const f = createFixture(registry)

  f.warehouse.setCushionMovementEnabled(true)

  assert.equal(f.warehouse.ensureCushionTravel().leaseRegistry, registry)
  assert.equal(f.warehouse.cushionLeaseRegistry, registry)
})
