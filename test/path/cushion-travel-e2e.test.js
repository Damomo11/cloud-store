'use strict'

const { barrelOnFloor } = require('../helpers/container-terrain')
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Warehouse = require('../../src/warehouse')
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
