'use strict'

const { EventEmitter } = require('node:events')
const { DEFAULT_CONFIG } = require('../../src/config')
const { CushionLeaseRegistry } = require('../../src/path/cushion-lease-registry')
const { CushionTravelController } = require('../../src/path/cushion-travel-controller')

function createControllerFixture (options = {}) {
  const {
    registry: providedRegistry,
    botId = 'BotA',
    enabled = true,
    debugEnabled = false,
    debugLogger,
    now = Date.now,
    sleep,
    ...timing
  } = options
  const config = structuredClone(DEFAULT_CONFIG)
  Object.assign(config.travel.cushion, {
    mountTimeoutMs: 20,
    lateMountGraceMs: 20,
    dismountTimeoutMs: 20,
    dismountAttempts: 2,
    ...timing
  })
  const registry = providedRegistry || new CushionLeaseRegistry({
    ttlMs: config.travel.cushion.leaseTtlMs
  })
  let enabledValue = Boolean(enabled)
  const bot = new EventEmitter()
  bot.username = botId
  bot.game = { dimension: 'overworld' }
  bot.entity = {
    id: 100,
    width: 0.6,
    height: 1.8,
    position: { x: 0, y: 64, z: 0 },
    attributes: {
      'player.entity_interaction_range': { value: 6 }
    }
  }
  bot.controlState = {}
  bot.entities = {
    1: { id: 1, name: 'cushion', position: { x: 4, y: 64, z: 0 } },
    2: { id: 2, name: 'cushion', position: { x: 8, y: 64, z: 0 } },
    3: { id: 3, name: 'cushion', position: { x: 12, y: 64, z: 0 } }
  }
  bot.vehicle = null
  bot.lookAt = async () => {}
  const controls = []
  bot.getControlState = state => Boolean(bot.controlState[state])
  bot.setControlState = (state, enabledState) => {
    controls.push([state, enabledState])
    bot.controlState[state] = enabledState
    if (state === 'sneak' && enabledState && bot.vehicle) {
      bot.vehicle = null
      bot.emit('dismount')
    }
  }
  bot.clearControlStates = () => { controls.push(['clear', false]) }
  let dismountCalls = 0
  bot.dismount = () => { dismountCalls++ }
  let clicks = 0
  bot.useOn = entity => {
    clicks++
    bot.vehicle = entity
    bot.entity.position = {
      x: entity.position.x,
      y: entity.position.y,
      z: entity.position.z
    }
    bot.emit('mount')
  }
  const pathfinderCalls = []
  bot.pathfinder = {
    cancelNow: reason => pathfinderCalls.push(['cancelNow', reason])
  }
  const logs = []
  const debugLogs = []
  let debugEnabledValue = Boolean(debugEnabled)
  const controller = new CushionTravelController({
    bot,
    botId: String(bot.username).toLowerCase(),
    config,
    leaseRegistry: registry,
    isEnabled: () => enabledValue,
    isDebugEnabled: () => debugEnabledValue,
    logger: line => logs.push(line),
    debugLogger: debugLogger || (line => debugLogs.push(line)),
    now,
    ...(sleep ? { sleep } : {})
  })
  return {
    bot,
    clicks: () => clicks,
    config,
    controller,
    controls,
    debugLogs,
    dismountCalls: () => dismountCalls,
    logs,
    pathfinderCalls,
    registry,
    setEnabled: enabledState => { enabledValue = Boolean(enabledState) },
    setDebugEnabled: enabledState => { debugEnabledValue = Boolean(enabledState) }
  }
}

module.exports = { createControllerFixture }
