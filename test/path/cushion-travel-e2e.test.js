'use strict'

const { barrelOnFloor } = require('../helpers/container-terrain')
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Warehouse = require('../../src/warehouse')
const CloudStoreService = require('../../src/service')
const { installVehicleDismountCompat } = require('../../src/vehicleDismountCompat')
const { DEFAULT_CONFIG } = require('../../src/config')
const { CushionLeaseRegistry, cushionLeaseKey } = require('../../src/path/cushion-lease-registry')
const minecraftData = require('minecraft-data')(DEFAULT_CONFIG.server.version)
const Vec3 = require('vec3')

function createBot (username, position = { x: 1, y: 65, z: 0 }) {
  const bot = new EventEmitter()
  bot.username = username
  bot.game = { dimension: 'overworld' }
  bot.entity = {
    id: Number(username.replace(/\D/g, '') || 1),
    position: { ...position },
    attributes: {
      'player.entity_interaction_range': { value: 6 }
    }
  }
  bot.entities = {
    1: { id: 1, name: 'cushion', position: { x: 7, y: 65, z: 0 } },
    2: { id: 2, name: 'cushion', position: { x: 13, y: 65, z: 0 } }
  }
  bot.vehicle = null
  bot.controlState = {}
  bot.controlCalls = []
  bot.pathfinder = { cancelNow: reason => { bot.pathfinderCalls.push(['cancelNow', reason]) } }
  bot.pathfinderCalls = []
  bot.lookAt = async () => {}
  bot.useOn = entity => {
    bot.vehicle = entity
    bot.entity.position = { ...entity.position }
    bot.emit('mount')
  }
  bot.setControlState = (state, enabled) => {
    bot.controlCalls.push([state, enabled])
    bot.controlState[state] = enabled
    if (state === 'sneak' && enabled && bot.vehicle) {
      bot.vehicle = null
      bot.emit('dismount')
    }
  }
  bot.clearControlStates = () => {}
  bot.getControlState = state => Boolean(bot.controlState[state])
  return bot
}

function createWarehouse (bot, registry, logs, pathCalls) {
  const config = structuredClone(DEFAULT_CONFIG)
  config.travel.cushion.mountTimeoutMs = 20
  config.travel.cushion.landingTimeoutMs = 20
  config.travel.cushion.dismountTimeoutMs = 20
  config.travel.cushion.clickIntervalMs = 200
  const warehouse = new Warehouse(bot, {}, {}, config, null, null, registry, line => logs.push(line))
  warehouse.setupMovements = () => {}
  warehouse.getStandPositionsAround = () => [{ x: 14, y: 65, z: 0 }]
  warehouse.gotoGoalWithRecovery = async goal => {
    pathCalls.push({ x: goal.x, y: goal.y, z: goal.z, from: { ...bot.entity.position } })
    bot.entity.position = { x: goal.x, y: goal.y, z: goal.z }
  }
  bot.pathfinderCalls = []
  return { config, warehouse }
}

function createTaskFixture () {
  const bot = createBot('BotA')
  const registry = new CushionLeaseRegistry()
  const { warehouse, config } = createWarehouse(bot, registry, [], [])
  const db = {
    runWithCommandContext: (_, fn) => fn(),
    runWithBotContext: (_, fn) => fn()
  }
  const service = new CloudStoreService(bot, db, {}, warehouse, config)
  bot._client = new EventEmitter()
  installVehicleDismountCompat(bot)
  bot.vehicle = { ...bot.entities[1], name: 'minecraft:cushion' }
  return { bot, registry, service, warehouse }
}

test('tasks wait for server dismount before recovery and teleport even with cushion travel disabled', async () => {
  const { bot, registry, service, warehouse } = createTaskFixture()
  warehouse.setCushionMovementEnabled(false)
  const order = []
  service.db.hasPendingPacking = () => true
  service.recoverOwnPacking = async () => { order.push('recover') }
  bot.setControlState = (name, value) => {
    bot.controlState[name] = value
    if (name !== 'sneak' || !value) return
    setImmediate(() => {
      order.push('server')
      bot._client.emit('set_passengers', { entityId: 1, passengers: [] })
    })
  }
  await service.enqueueTask('player', 'withdraw', () => {
    order.push('teleport')
    assert.equal(bot.vehicle, null)
    assert.equal(bot.controlState.sneak, false)
  })
  assert.deepEqual(order, ['server', 'recover', 'teleport'])
  assert.equal(registry.leases.size, 0)
  assert.equal(warehouse.hasActiveCushionTravel(), false)
  assert.equal(bot.listenerCount('dismount'), 0)
})

test('unconfirmed dismount blocks work and a later task can recover the same seat', async () => {
  const { bot, registry, service, warehouse } = createTaskFixture()
  const original = bot.setControlState
  bot.setControlState = (name, value) => { bot.controlState[name] = value }
  let runs = 0
  const start = () => service.enqueueTask('player', 'deposit', () => { runs++ })
  await assert.rejects(start(), { code: 'CUSHION_DISMOUNT_FAILED' })
  assert.equal(runs, 0)
  assert.equal(bot.controlState.sneak, false)
  assert.equal(bot.listenerCount('dismount'), 0)
  assert.equal(service.active, null)
  assert.equal(warehouse.hasActiveCushionTravel(), false)
  assert.equal(registry.leases.size, 1)
  bot.setControlState = original
  await start()
  assert.equal(bot.vehicle, null)
  assert.equal(runs, 1)
  assert.equal(registry.leases.size, 0)
})

test('cancellation while standing up prevents packing recovery and the queued task', async () => {
  const { bot, service } = createTaskFixture()
  service.db.hasPendingPacking = () => true
  service.recoverOwnPacking = async () => assert.fail('recovery after cancellation')
  bot.once('dismount', () => { service.active.cancelled = true })
  await assert.rejects(service.enqueueTask('player', 'withdraw', () => assert.fail('started after cancellation')), /取消/)
  assert.equal(bot.controlState.sneak, false)
})

test('an unrelated dismount event cannot release the occupied seat or start work', async () => {
  const { bot, service, registry } = createTaskFixture()
  bot.setControlState = (name, enabled) => {
    if (enabled) bot.emit('dismount', { id: 2 })
  }
  await assert.rejects(service.enqueueTask('player', 'sync', () => assert.fail('still seated')), { code: 'CUSHION_DISMOUNT_FAILED' })
  assert.equal(registry.leases.size, 1)
})

test('standing bots and minecart riders keep their controls when starting a task', async () => {
  const { bot, service } = createTaskFixture()
  for (const vehicle of [null, { id: 5, name: 'minecart' }]) {
    bot.vehicle = vehicle
    const result = await service.enqueueTask('player', 'craft', () => bot.vehicle)
    assert.equal(result, vehicle)
  }
  assert.deepEqual(bot.controlCalls, [])
})

test('Warehouse cushion travel completes real hops, residual pathing, safe opening, and contention cleanup', async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const bot = createBot('BotA')
  const logs = []
  const pathCalls = []
  const { warehouse } = createWarehouse(bot, registry, logs, pathCalls)

  warehouse.setCushionMovementEnabled(true)
  await warehouse.gotoNear(20, 65, 0)

  assert.deepEqual(pathCalls, [{ x: 14, y: 65, z: 0, from: { x: 13, y: 65, z: 0 } }])
  assert.deepEqual(bot.entity.position, { x: 14, y: 65, z: 0 })
  assert.deepEqual(bot.controlCalls, [
    ['sneak', true],
    ['sneak', false]
  ])
  const firstRoute = JSON.parse(logs[0].slice('[cushion-travel] '.length))
  assert.equal(firstRoute.hops, 2)
  assert.equal(firstRoute.clicks, 2)
  assert.equal(firstRoute.fallbackPath, true)

  let opened = null
  const chest = { x: 15, y: 65, z: 0 }
  bot.blockAt = barrelOnFloor(chest)
  bot.entity.position = new (require('vec3'))(14, 65, 0)
  warehouse.openContainerBlock = async () => {
    opened = {
      vehicleAtOpen: bot.vehicle,
      positionAtOpen: { ...bot.entity.position }
    }
    return {}
  }
  await warehouse.openContainerAt(chest)
  assert.deepEqual(opened.vehicleAtOpen, null)
  assert.deepEqual(opened.positionAtOpen, { x: 14, y: 65, z: 0 })

  const firstOwner = registry.tryAcquire({ ownerId: 'bota', dimension: 'overworld', x: 7, y: 65, z: 0 })
  const secondOwner = registry.tryAcquire({ ownerId: 'bota', dimension: 'overworld', x: 13, y: 65, z: 0 })
  assert.ok(firstOwner)
  assert.ok(secondOwner)
  assert.equal(registry.tryAcquire({ ownerId: 'botb', dimension: 'overworld', x: 7, y: 65, z: 0 }), null)
  assert.equal(registry.tryAcquire({ ownerId: 'botb', dimension: 'overworld', x: 13, y: 65, z: 0 }), null)
  registry.releaseOwner('bota')

  assert.equal(registry.leases.size, 0)
  assert.equal(warehouse.cushionTravel.active, null)
  assert.equal(bot.vehicle, null)
  assert.equal(bot.listenerCount('mount'), 0)
  assert.equal(bot.listenerCount('dismount'), 0)

  const pathBot = createBot('BotPath')
  const pathLogs = []
  const pathCallsOnly = []
  const { warehouse: pathWarehouse } = createWarehouse(pathBot, new CushionLeaseRegistry(), pathLogs, pathCallsOnly)
  pathWarehouse.setCushionMovementEnabled(false)
  pathWarehouse.setupMovements = Warehouse.prototype.setupMovements.bind(pathWarehouse)
  pathBot.registry = minecraftData
  pathBot.pathfinder.setMovements = movements => { pathBot.pathfinder.movements = movements }
  pathBot.entity.position = new Vec3(1, 65, 0)
  pathBot.pathfinder.goto = async goal => {
    pathBot.pathfinderCalls.push(['goto', goal.constructor.name, goal.x, goal.y, goal.z])
    pathBot.entity.position = new Vec3(goal.x, goal.y, goal.z)
  }
  pathWarehouse.gotoGoalWithRecovery = Warehouse.prototype.gotoGoalWithRecovery.bind(pathWarehouse)
  await pathWarehouse.gotoNear(20, 65, 0)
  assert.equal(pathLogs.length, 0)
  assert.deepEqual(pathBot.pathfinderCalls, [
    ['goto', 'GoalBlock', 14, 65, 0]
  ])
  assert.equal(pathBot.pathfinder.movements?.canDig, false)
  assert.equal(pathWarehouse.cushionTravel, null)
})

test('contention uses the coordinate lease key without waiting or cross-bot state', () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const first = registry.tryAcquire({ ownerId: 'bota', dimension: 'overworld', x: 7, y: 65, z: 0 })
  const second = registry.tryAcquire({ ownerId: 'bota', dimension: 'overworld', x: 13, y: 65, z: 0 })
  assert.equal(first.key, cushionLeaseKey('overworld', { x: 7, y: 65, z: 0 }))
  assert.ok(second)
  assert.equal(registry.tryAcquire({ ownerId: 'botb', dimension: 'overworld', x: 7, y: 65, z: 0 }), null)
  assert.equal(registry.tryAcquire({ ownerId: 'botb', dimension: 'overworld', x: 13, y: 65, z: 0 }), null)
  assert.equal(registry.releaseOwner('bota'), 2)
  assert.equal(registry.leases.size, 0)
})
