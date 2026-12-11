'use strict'

const { barrelOnFloor } = require('../helpers/container-terrain')
const test = require('node:test')
const assert = require('node:assert/strict')
const Warehouse = require('../../src/warehouse')
const { DEFAULT_CONFIG } = require('../../src/config')
const { CushionLeaseRegistry } = require('../../src/path/cushion-lease-registry')

function createFixture (cushionLeaseRegistry = null, debugLines = null, cushionEnabled = true) {
  const config = structuredClone(DEFAULT_CONFIG)
  config.travel.cushion.enabled = cushionEnabled
  const bot = {
    username: 'BotA',
    entity: { position: { x: 0, y: 64, z: 0 } },
    vehicle: null,
    useOn: () => {}
  }
  const pathCalls = []
  let pathStartPosition = null
  const warehouse = new Warehouse(
    bot,
    {},
    {},
    config,
    null,
    null,
    cushionLeaseRegistry,
    null,
    debugLines ? line => debugLines.push(line) : null
  )
  warehouse.setupMovements = () => {}
  warehouse.getStandPositionsAround = () => [{ x: 11, y: 64, z: 0 }]
  warehouse.gotoGoalWithRecovery = async goal => {
    pathStartPosition = { ...bot.entity.position }
    pathCalls.push({ x: goal.x, y: goal.y, z: goal.z })
  }
  bot.pathfinder = {}
  return { bot, config, pathCalls, get pathStartPosition () { return pathStartPosition }, warehouse }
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

test('warehouse starts in cushion mode and falls back to path when the route is incomplete', async () => {
  const f = createFixture()
  let cushionCalls = 0
  f.warehouse.cushionTravel = {
    approach: async () => {
      cushionCalls++
      return { outcome: 'exhausted', dismounted: true }
    },
    abort: () => {}
  }

  assert.equal(f.warehouse.cushionMovementEnabled, true)
  await f.warehouse.gotoNear(10, 64, 0)

  assert.equal(cushionCalls, 1)
  assert.deepEqual(f.pathCalls, [{ x: 11, y: 64, z: 0 }])
})

test('warehouse starts in path mode when config disables cushion movement', () => {
  const f = createFixture(null, null, false)

  assert.equal(f.warehouse.cushionMovementEnabled, false)
})

test('path mode stays silent when explicitly selected even when the cushion logger exists', async () => {
  const debugLines = []
  const f = createFixture(null, debugLines)
  f.warehouse.setCushionMovementEnabled(false)

  await f.warehouse.gotoNear(10, 64, 0)

  assert.equal(f.warehouse.cushionTravel, null)
  assert.deepEqual(f.pathCalls, [{ x: 11, y: 64, z: 0 }])
  assert.deepEqual(debugLines, [])
})

test('cushion debug logs explain path selection without creating a cushion controller', async () => {
  const debugLines = []
  const f = createFixture(null, debugLines)

  f.warehouse.setCushionMovementEnabled(false)
  f.warehouse.setCushionTravelDebugEnabled(true)
  await f.warehouse.gotoNear(10, 64, 0)

  assert.equal(f.warehouse.cushionTravel, null)
  assert.deepEqual(f.pathCalls, [{ x: 11, y: 64, z: 0 }])
  const records = debugLines.map(line => {
    assert.match(line, /^\[cushion-travel-debug\] /)
    return JSON.parse(line.slice('[cushion-travel-debug] '.length))
  })
  const selected = records.find(record => record.event === 'path_mode_selected')
  assert.ok(selected)
  assert.equal(selected.mode, 'path')
  assert.deepEqual(selected.target, { x: 10, y: 64, z: 0 })
  assert.equal(selected.cushionMovementEnabled, false)
  assert.ok(records.some(record => record.event === 'path_start'))
  assert.ok(records.some(record => record.event === 'path_candidate_attempt'))
  assert.ok(records.some(record => record.event === 'path_finished' && record.outcome === 'success'))
})

test('a failing cushion debug writer cannot suppress default pathfinder movement', async () => {
  const f = createFixture(null, [])
  f.warehouse.cushionTravelDebugWriter = () => { throw new Error('debug sink unavailable') }
  f.warehouse.setCushionMovementEnabled(false)
  f.warehouse.setCushionTravelDebugEnabled(true)

  await f.warehouse.gotoNear(10, 64, 0)

  assert.equal(f.warehouse.cushionTravel, null)
  assert.deepEqual(f.pathCalls, [{ x: 11, y: 64, z: 0 }])
})

test('path failures emit detailed diagnostic boundaries before propagating', async () => {
  const debugLines = []
  const f = createFixture(null, debugLines)
  f.warehouse.cushionTravelDebugWriter = line => debugLines.push(line)
  f.warehouse.setCushionMovementEnabled(false)
  f.warehouse.gotoGoalWithRecovery = async () => {
    const error = new Error('path unavailable')
    error.code = 'PATH_UNAVAILABLE'
    throw error
  }
  f.warehouse.setCushionTravelDebugEnabled(true)

  await assert.rejects(
    f.warehouse.gotoNear(10, 64, 0),
    error => error.code === 'PATH_UNAVAILABLE'
  )

  const records = debugLines.map(line => JSON.parse(line.slice('[cushion-travel-debug] '.length)))
  assert.ok(records.some(record => record.event === 'path_candidate_failed'))
  assert.ok(records.some(record => record.event === 'path_fallback'))
  assert.ok(records.some(record => record.event === 'path_error' && record.error.code === 'PATH_UNAVAILABLE'))
})

test('cushion mode attempts one confirmed hop then uses pathfinder from the real landing point', async () => {
  const debugLines = []
  const f = createFixture(null, debugLines)
  f.warehouse.setCushionMovementEnabled(true)
  f.warehouse.setCushionTravelDebugEnabled(true)
  const calls = []
  f.warehouse.cushionTravel = {
    approach: async options => {
      calls.push(options)
      f.bot.entity.position = { x: 4, y: 65, z: 0 }
      return { outcome: 'exhausted', dismounted: true }
    },
    abort: () => {}
  }

  await f.warehouse.gotoNear(10, 64, 0)

  assert.equal(calls.length, 1)
  const { routeId, ...calledOptions } = calls[0]
  assert.ok(routeId.startsWith(`${f.warehouse.botId}:warehouse:`))
  assert.deepEqual(calledOptions, {
    target: { x: 10, y: 64, z: 0 },
    maxHops: f.config.travel.cushion.maxHops,
    arrivalRadius: 2
  })
  assert.deepEqual(f.pathCalls, [{ x: 11, y: 64, z: 0 }])
  assert.deepEqual(f.pathStartPosition, { x: 4, y: 65, z: 0 })
  const records = debugLines.map(line => JSON.parse(line.slice('[cushion-travel-debug] '.length)))
  assert.ok(records.every(record => record.routeId === routeId))
  assert.ok(records.some(record => record.event === 'cushion_mode_request' && record.mode === 'cushion'))
  assert.ok(records.some(record => record.event === 'cushion_route_result' && record.result.outcome === 'exhausted'))
  assert.ok(records.some(record => record.event === 'path_mode_selected' && record.reason === 'CUSHION_ROUTE_INCOMPLETE'))
})

test('exhausted route within the arrival radius still runs residual pathfinder', async () => {
  const f = createFixture()
  f.warehouse.setCushionMovementEnabled(true)
  f.warehouse.cushionTravel = {
    approach: async () => {
      f.bot.entity.position = { x: 10, y: 65, z: 0 }
      return { outcome: 'exhausted', dismounted: true }
    },
    abort: () => {}
  }

  await f.warehouse.gotoNear(10, 64, 0)

  assert.deepEqual(f.pathCalls, [{ x: 11, y: 64, z: 0 }])
  assert.deepEqual(f.pathStartPosition, { x: 10, y: 65, z: 0 })
})

test('a cancelled route in cushion mode blocks residual pathfinder', async () => {
  const f = createFixture()
  f.warehouse.setCushionMovementEnabled(true)
  f.warehouse.cushionTravel = {
    approach: async () => {
      f.bot.entity.position = { x: 10, y: 65, z: 0 }
      return { outcome: 'exhausted', reason: 'CANCELLED', cancelReason: 'task fuse', dismounted: true }
    },
    abort: () => {}
  }

  await assert.rejects(
    f.warehouse.gotoNear(10, 64, 0),
    error => error.code === 'CUSHION_ROUTE_CANCELLED' && error.cancelReason === 'task fuse'
  )

  assert.deepEqual(f.pathCalls, [])
})

test('a cushion control preparation failure does not start residual pathfinder', async () => {
  const f = createFixture()
  f.warehouse.setCushionMovementEnabled(true)
  f.warehouse.cushionTravel = {
    approach: async () => ({ outcome: 'exhausted', reason: 'CUSHION_CONTROL_FAILED', dismounted: true }),
    abort: () => {}
  }

  await assert.rejects(
    f.warehouse.gotoNear(10, 64, 0),
    error => error.code === 'CUSHION_CONTROL_FAILED'
  )

  assert.deepEqual(f.pathCalls, [])
})

test('turning cushion mode off may finish the current request with residual pathfinder', async () => {
  const f = createFixture()
  f.warehouse.setCushionMovementEnabled(true)
  f.warehouse.cushionTravel = {
    approach: async () => {
      f.bot.entity.position = { x: 7, y: 65, z: 0 }
      f.warehouse.setCushionMovementEnabled(false)
      return { outcome: 'exhausted', reason: 'CANCELLED', cancelReason: 'mode disabled', dismounted: true }
    },
    abort: () => {}
  }

  await f.warehouse.gotoNear(10, 64, 0)

  assert.deepEqual(f.pathCalls, [{ x: 11, y: 64, z: 0 }])
  assert.deepEqual(f.pathStartPosition, { x: 7, y: 65, z: 0 })
})

test('an unresolved cancelled click blocks residual pathfinder after mode changes', async () => {
  const f = createFixture()
  f.warehouse.setCushionMovementEnabled(true)
  f.warehouse.cushionTravel = {
    approach: async () => {
      f.warehouse.setCushionMovementEnabled(false)
      return {
        outcome: 'exhausted',
        reason: 'CANCELLED',
        cancelReason: 'mode disabled',
        dismounted: true,
        mountUnsettled: true
      }
    },
    abort: () => {}
  }

  await assert.rejects(
    f.warehouse.gotoNear(10, 64, 0),
    error => error.code === 'CUSHION_MOUNT_UNSETTLED'
  )

  assert.deepEqual(f.pathCalls, [])
})

test('a null cushion result still runs residual pathfinder from the actual position', async () => {
  const f = createFixture()
  f.warehouse.setCushionMovementEnabled(true)
  f.warehouse.cushionTravel = {
    approach: async () => {
      f.bot.entity.position = { x: 7, y: 65, z: 0 }
      return null
    },
    abort: () => {}
  }

  await f.warehouse.gotoNear(10, 64, 0)

  assert.deepEqual(f.pathCalls, [{ x: 11, y: 64, z: 0 }])
  assert.deepEqual(f.pathStartPosition, { x: 7, y: 65, z: 0 })
})

test('an undefined cushion result still runs residual pathfinder from the actual position', async () => {
  const f = createFixture()
  f.warehouse.setCushionMovementEnabled(true)
  f.warehouse.cushionTravel = {
    approach: async () => {
      f.bot.entity.position = { x: 6, y: 65, z: 0 }
      return undefined
    },
    abort: () => {}
  }

  await f.warehouse.gotoNear(10, 64, 0)

  assert.deepEqual(f.pathCalls, [{ x: 11, y: 64, z: 0 }])
  assert.deepEqual(f.pathStartPosition, { x: 6, y: 65, z: 0 })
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

test('an arrived route with a remaining cushion vehicle never starts inventory path movement', async () => {
  const f = createFixture()
  f.warehouse.setCushionMovementEnabled(true)
  f.warehouse.cushionTravel = {
    approach: async () => {
      f.bot.vehicle = { id: 1, name: 'cushion' }
      return { outcome: 'arrived', dismounted: false }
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

test('warehouse reports whether a cushion route still needs cleanup', () => {
  const f = createFixture()

  assert.equal(f.warehouse.hasActiveCushionTravel(), false)
  f.warehouse.ensureCushionTravel().active = { routeId: 'active' }
  assert.equal(f.warehouse.hasActiveCushionTravel(), true)
})

test('cylinder container navigation enters cushion mode at the cylinder stand', async () => {
  const f = createFixture()
  const Vec3 = require('vec3')
  f.bot.entity.position = new Vec3(0.5, 64, 0.5)
  f.bot.blockAt = barrelOnFloor({ x: 10, y: 64, z: 2 })
  f.config.warehouse.layoutMode = 'cylinder'
  f.config.warehouse.cylinder = {
    axis: 'x',
    tunnelCenter: { x: 0, y: 64, z: 0 },
    yOffsets: [0]
  }
  f.warehouse.getCylinderStandCandidates = () => [{ x: 10, y: 64, z: 0 }]
  f.warehouse.setCushionMovementEnabled(true)
  const calls = []
  f.warehouse.cushionTravel = {
    approach: async options => {
      calls.push(options)
      f.bot.entity.position = options.target
      return { outcome: 'arrived', dismounted: true }
    },
    abort: () => {}
  }

  await f.warehouse.gotoForContainer({ x: 10, y: 64, z: 2 })

  assert.deepEqual(calls, [{
    target: new Vec3(10.5, 64, 0.5),
    maxHops: f.config.travel.cushion.maxHops,
    arrivalRadius: 2
  }])
  assert.deepEqual(f.pathCalls, [])
})

test('cylinder container navigation keeps direct pathing when cushion mode is disabled', async () => {
  const f = createFixture()
  const Vec3 = require('vec3')
  f.bot.entity.position = new Vec3(0.5, 64, 0.5)
  f.bot.blockAt = barrelOnFloor({ x: 10, y: 64, z: 2 })
  f.config.warehouse.layoutMode = 'cylinder'
  f.config.warehouse.cylinder = {
    axis: 'x',
    tunnelCenter: { x: 0, y: 64, z: 0 },
    yOffsets: [0]
  }
  f.warehouse.getCylinderStandCandidates = () => [{ x: 10, y: 64, z: 0 }]
  f.warehouse.setCushionMovementEnabled(false)
  const calls = []
  f.warehouse.cushionTravel = {
    approach: async options => calls.push(options),
    abort: () => {}
  }

  f.warehouse.gotoWithMovements = async goal => {
    f.pathCalls.push({ x: goal.x, y: goal.y, z: goal.z })
    f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  }

  await f.warehouse.gotoForContainer({ x: 10, y: 64, z: 2 })

  assert.deepEqual(calls, [])
  assert.deepEqual(f.pathCalls, [{ x: 10, y: 64, z: 0 }])
})

test('cylinder navigation stops instead of retrying another stand while still mounted', async () => {
  const f = createFixture()
  const Vec3 = require('vec3')
  f.bot.entity.position = new Vec3(0.5, 64, 0.5)
  f.bot.blockAt = barrelOnFloor({ x: 10, y: 64, z: 2 })
  f.config.warehouse.layoutMode = 'cylinder'
  f.config.warehouse.cylinder = {
    axis: 'x',
    tunnelCenter: { x: 0, y: 64, z: 0 },
    yOffsets: [0, -1]
  }
  f.warehouse.getCylinderStandCandidates = () => [
    { x: 10, y: 64, z: 0 },
    { x: 10, y: 63, z: 0 }
  ]
  f.warehouse.setCushionMovementEnabled(true)
  let calls = 0
  f.warehouse.cushionTravel = {
    approach: async () => {
      calls++
      f.bot.vehicle = { id: 1, name: 'cushion' }
      return { outcome: 'exhausted', dismounted: false }
    },
    abort: () => {}
  }

  await assert.rejects(
    f.warehouse.gotoForContainer({ x: 10, y: 64, z: 2 }),
    error => error.code === 'CUSHION_DISMOUNT_FAILED'
  )

  assert.equal(calls, 1)
  assert.deepEqual(f.pathCalls, [])
})
