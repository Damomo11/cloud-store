'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createControllerFixture } = require('./cushion-travel-fixtures')
const {
  CushionLeaseRegistry,
  cushionLeaseKey
} = require('../../src/path/cushion-lease-registry')
const sharedLeaseSupported = typeof CushionLeaseRegistry.prototype.acquire === 'function'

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

test('a jump fallback dismounts when Shift is not confirmed by the server', async () => {
  const f = createControllerFixture({
    dismountTimeoutMs: 5,
    dismountAttempts: 1,
    dismountFallbacks: ['jump']
  })
  f.bot.setControlState = (state, enabled) => {
    f.controls.push([state, enabled])
    f.bot.controlState[state] = enabled
  }
  let jumpDismounts = 0
  f.bot.dismount = () => {
    jumpDismounts++
    f.bot.vehicle = null
    f.bot.emit('dismount')
  }

  const result = await f.controller.approach({
    target: { x: 4, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.dismounted, true)
  assert.equal(f.bot.vehicle, null)
  assert.equal(jumpDismounts, 1)
})

test('cushion lookAt uses a Mineflayer-compatible Vec3 before clicking', async () => {
  const f = createControllerFixture()
  let lookedAt = null
  f.bot.lookAt = async target => {
    if (typeof target?.minus !== 'function') {
      throw new TypeError('point.minus is not a function')
    }
    lookedAt = target
  }

  const result = await f.controller.approach({
    target: { x: 4, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.outcome, 'arrived')
  assert.equal(result.hops, 1)
  assert.equal(f.clicks(), 1)
  assert.equal(lookedAt.x, 4)
  assert.equal(lookedAt.y, 64.125)
  assert.equal(lookedAt.z, 0)
})

test('cushion selection respects the server entity interaction range', async () => {
  const f = createControllerFixture({ debugEnabled: true, interactionRange: null })
  f.bot.entity.attributes = {
    'player.entity_interaction_range': { value: 3 }
  }
  f.bot.entities = {
    1: { id: 1, name: 'cushion', position: { x: 5.5, y: 64, z: 0 } },
    2: { id: 2, name: 'cushion', position: { x: 2.5, y: 64, z: 0 } }
  }
  const defaultUseOn = f.bot.useOn
  let usedEntity = null
  f.bot.useOn = entity => {
    usedEntity = entity
    return defaultUseOn(entity)
  }

  const result = await f.controller.approach({
    target: { x: 8, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.hops, 1)
  assert.equal(f.clicks(), 1)
  assert.equal(usedEntity.id, 2)
  const scan = f.debugLogs
    .map(line => JSON.parse(line.slice('[cushion-travel-debug] '.length)))
    .find(record => record.event === 'candidate_scan')
  assert.equal(scan.interactionRange, 3)
  assert.equal(scan.interactionRangeSource, 'player.entity_interaction_range')
  assert.equal(scan.localCushions.interactionRange, 3)
})

test('a seated player can select the next cushion by its hitbox instead of its center', async () => {
  const f = createControllerFixture({ debugEnabled: true, interactionRange: null })
  f.bot.entity.attributes = {
    'player.entity_interaction_range': { value: 1 }
  }
  f.bot.entities = {
    1: { id: 1, name: 'cushion', width: 1, height: 0.25, position: { x: 1, y: 64, z: 0 } },
    2: { id: 2, name: 'cushion', width: 1, height: 0.25, position: { x: 2, y: 64, z: 0 } }
  }
  const defaultUseOn = f.bot.useOn
  f.bot.useOn = entity => {
    defaultUseOn(entity)
    f.bot.entity.position = { x: entity.position.x, y: entity.position.y - 0.35, z: entity.position.z }
  }

  const result = await f.controller.approach({
    target: { x: 3, y: 64, z: 0 },
    maxHops: 2
  })

  assert.equal(result.outcome, 'arrived')
  assert.deepEqual(result.cushionEntityIds, [1, 2])
  const scans = f.debugLogs
    .map(line => JSON.parse(line.slice('[cushion-travel-debug] '.length)))
    .filter(record => record.event === 'candidate_scan')
  assert.equal(scans.length, 2)
  const next = scans[1].localCushions.entities.find(entity => entity.id === 2)
  assert.equal(next.withinInteractionRadius, true)
  assert.ok(next.interactionDistance < 1)
  assert.ok(next.distance > 1)
})

test('the default six-block hitbox range chains distant cushions', async () => {
  const f = createControllerFixture({ debugEnabled: true })
  f.bot.entities = {
    1: { id: 1, name: 'cushion', width: 1, height: 0.25, position: { x: 6, y: 64, z: 0 } },
    2: { id: 2, name: 'cushion', width: 1, height: 0.25, position: { x: 12, y: 64, z: 0 } }
  }

  const result = await f.controller.approach({
    target: { x: 12, y: 64, z: 0 },
    maxHops: 2
  })

  assert.equal(result.outcome, 'arrived')
  assert.deepEqual(result.cushionEntityIds, [1, 2])
  const scan = f.debugLogs
    .map(line => JSON.parse(line.slice('[cushion-travel-debug] '.length)))
    .find(record => record.event === 'candidate_scan')
  assert.equal(scan.interactionRange, 5.2)
  assert.equal(scan.interactionRangeSource, 'config')
  const target = scan.localCushions.entities.find(entity => entity.id === 1)
  assert.ok(Math.abs(target.distance - 6) < 1e-9)
  assert.ok(Math.abs(target.interactionDistance - 5.2) < 1e-9)
})

test('a completed route emits one structured summary with the confirmed landing', async () => {
  const f = createControllerFixture()

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 128
  })

  const summaries = f.logs.filter(line => typeof line === 'string' && line.startsWith('[cushion-travel] '))
  assert.equal(summaries.length, 1)
  const record = JSON.parse(summaries[0].slice('[cushion-travel] '.length))
  assert.equal(record.botId, 'bota')
  assert.equal(record.dimension, 'overworld')
  assert.deepEqual(record.target, { x: 14, y: 64, z: 0 })
  assert.deepEqual(record.start, { x: 0, y: 64, z: 0 })
  assert.deepEqual(record.end, { x: 12, y: 64, z: 0 })
  assert.equal(record.hops, result.hops)
  assert.equal(record.clicks, result.clicks)
  assert.equal(record.outcome, 'arrived')
  assert.equal(record.fallbackPath, false)
  assert.equal(record.reason, '')
  assert.equal(typeof record.timestamp, 'string')
  assert.equal(typeof record.elapsedMs, 'number')
})

test('a route records every cushion entity it clicks in order', async () => {
  const f = createControllerFixture({ debugEnabled: true })

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 3
  })

  assert.equal(result.outcome, 'arrived')
  assert.deepEqual(result.cushionEntityIds, [1, 2, 3])
  const summary = JSON.parse(f.logs[0].slice('[cushion-travel] '.length))
  assert.deepEqual(summary.cushionEntityIds, [1, 2, 3])
  const finish = f.debugLogs
    .map(line => JSON.parse(line.slice('[cushion-travel-debug] '.length)))
    .find(record => record.event === 'route_finish')
  assert.deepEqual(finish.cushionEntityIds, [1, 2, 3])
})

test('signed negative server entity ids are preserved through cushion ownership', async () => {
  const f = createControllerFixture()
  const id = -1055888145
  f.bot.entities = {
    [id]: { id, name: 'cushion', position: { x: 4, y: 64, z: 0 } }
  }

  const result = await f.controller.approach({
    target: { x: 4, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.outcome, 'arrived')
  assert.equal(f.clicks(), 1)
  assert.deepEqual(result.cushionEntityIds, [id])
})

test('a residual cushion explicitly taken over by the route is recorded as owned', async () => {
  const f = createControllerFixture()
  f.bot.vehicle = { id: 99, name: 'cushion', position: { x: 0, y: 64, z: 0 } }

  const result = await f.controller.approach({
    target: { x: 0, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.outcome, 'arrived')
  assert.deepEqual(result.cushionEntityIds, [99])
})

test('cushion debug logs stay silent by default', async () => {
  const f = createControllerFixture()

  await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 2
  })

  assert.equal(f.debugLogs.length, 0)
  assert.equal(f.logs.filter(line => line.startsWith('[cushion-travel] ')).length, 1)
})

test('enabled cushion debug logs expose the complete hop and cleanup state', async () => {
  const f = createControllerFixture({ debugEnabled: true })

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 3
  })

  assert.equal(result.outcome, 'arrived')
  assert.equal(result.hops, 3)
  const records = f.debugLogs.map(line => {
    assert.match(line, /^\[cushion-travel-debug\] /)
    return JSON.parse(line.slice('[cushion-travel-debug] '.length))
  })
  assert.ok(records.length >= 10)
  for (const record of records) {
    assert.equal(record.botId, 'bota')
    assert.equal(record.dimension, 'overworld')
    assert.equal(typeof record.timestamp, 'string')
    assert.equal(typeof record.routeId, 'string')
    assert.equal(typeof record.event, 'string')
    assert.equal(typeof record.elapsedMs, 'number')
    assert.ok('position' in record)
    assert.ok('vehicle' in record)
  }
  const events = new Set(records.map(record => record.event))
  for (const event of [
    'route_request',
    'pathfinder_cancel',
    'arrival_check',
    'candidate_selected',
    'lease_acquired',
    'look_start',
    'validation_passed',
    'click_ready',
    'click_sent',
    'mount_confirmed',
    'landing_confirmed',
    'hop_complete',
    'cleanup_start',
    'dismount_confirmed',
    'lease_released',
    'route_finish'
  ]) {
    assert.ok(events.has(event), `missing ${event}`)
  }
  assert.ok(records.some(record => record.event === 'hop_complete' && record.hop === 3))
  assert.ok(records.some(record => record.event === 'route_finish' && record.outcome === 'arrived'))
  const scan = records.find(record => record.event === 'candidate_scan')
  assert.ok(scan)
  assert.ok(Array.isArray(scan.registryLeases))
  assert.ok(Array.isArray(scan.localCushions?.entities))
  const nearest = scan.localCushions.entities.find(entity => entity.id === 1)
  assert.ok(nearest)
  assert.equal(nearest.distance, 4)
  assert.equal(nearest.distanceToTarget, 10)
  assert.equal(nearest.withinInteractionRadius, true)
  assert.equal(nearest.improvesTarget, true)
  assert.equal(nearest.visited, false)
  assert.equal(nearest.leaseOwner, null)
  assert.equal(nearest.reason, 'available')
})

test('a failing detailed cushion log writer cannot affect route execution or cleanup', async () => {
  let attempts = 0
  const f = createControllerFixture({
    debugEnabled: true,
    debugLogger: () => {
      attempts++
      throw new Error('debug sink unavailable')
    }
  })

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 3
  })

  assert.equal(result.outcome, 'arrived')
  assert.equal(result.dismounted, true)
  assert.ok(attempts > 0)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
  assert.equal(f.logs.filter(line => line.startsWith('[cushion-travel] ')).length, 1)
})

test('cushion travel restores sneak without clearing unrelated control states', async () => {
  const f = createControllerFixture()
  f.bot.controlState = { forward: true, jump: true, sneak: true }
  f.bot.getControlState = name => Boolean(f.bot.controlState[name])
  f.bot.setControlState = (state, enabled) => {
    f.controls.push([state, enabled])
    f.bot.controlState[state] = enabled
    if (state === 'sneak' && enabled && f.bot.vehicle) {
      f.bot.vehicle = null
      f.bot.emit('dismount')
    }
  }

  await f.controller.approach({ target: { x: 4, y: 64, z: 0 }, maxHops: 1 })

  assert.deepEqual(f.bot.controlState, { forward: true, jump: true, sneak: true })
  assert.ok(f.controls.some(([state, enabled]) => state === 'sneak' && enabled === false))
  assert.equal(f.controls.some(([state]) => state === 'clear'), false)
})

test('a cushion use cannot start while sneak cannot be cleared safely', async () => {
  const f = createControllerFixture()
  f.bot.controlState = { sneak: true }
  f.bot.getControlState = state => Boolean(f.bot.controlState[state])
  f.bot.setControlState = (state, enabled) => {
    f.controls.push([state, enabled])
    if (state === 'sneak' && !enabled) throw new Error('control packet unavailable')
  }

  const result = await f.controller.approach({ target: { x: 4, y: 64, z: 0 }, maxHops: 1 })

  assert.equal(result.reason, 'CUSHION_CONTROL_FAILED')
  assert.equal(f.clicks(), 0)
  assert.equal(f.registry.leases.size, 0)
  assert.equal(f.controller.active, null)
})

test('cushion debug distinguishes expired leases from active contention', async () => {
  const f = createControllerFixture({ debugEnabled: true })
  const key = cushionLeaseKey('overworld', { x: 4, y: 64, z: 0 })
  f.registry.leases.set(key, {
    id: 'expired-lease',
    ownerId: 'otherbot',
    key,
    dimension: 'overworld',
    x: 4,
    y: 64,
    z: 0,
    expiresAt: 0
  })

  await f.controller.approach({ target: { x: 14, y: 64, z: 0 }, maxHops: 1 })

  const records = f.debugLogs.map(line => JSON.parse(line.slice('[cushion-travel-debug] '.length)))
  const scan = records.find(record => record.event === 'candidate_scan')
  const cushion = scan.localCushions.entities.find(entity => entity.key === key)
  assert.equal(cushion.leaseOwner, 'otherbot')
  assert.equal(cushion.leaseExpired, true)
  assert.equal(cushion.reason, 'available')
})

test('a dismount failure logs before propagating and never enables fallback', async () => {
  const f = createControllerFixture({ dismountTimeoutMs: 5 })
  f.bot.useOn = entity => {
    f.bot.vehicle = entity
    f.bot.entity.position = { ...entity.position }
    f.bot.emit('mount')
  }
  f.bot.setControlState = () => {}

  await assert.rejects(
    f.controller.approach({ target: { x: 14, y: 64, z: 0 } }),
    error => error.code === 'CUSHION_DISMOUNT_FAILED'
  )

  const summaries = f.logs.filter(line => typeof line === 'string' && line.startsWith('[cushion-travel] '))
  assert.equal(summaries.length, 1)
  const record = JSON.parse(summaries[0].slice('[cushion-travel] '.length))
  assert.equal(record.outcome, 'exhausted')
  assert.equal(record.reason, 'CUSHION_DISMOUNT_FAILED')
  assert.equal(record.fallbackPath, false)
})

test('a logger failure cannot suppress a route result or cleanup', async () => {
  const f = createControllerFixture()
  f.controller.logger = () => { throw new Error('log sink failed') }

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.dismounted, true)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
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

test('abort wakes an in-flight mount wait and keeps an unconfirmed lease protected', async () => {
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
  assert.equal(result.cancelReason, 'mode disabled')
  assert.equal(result.hops, 0)
  assert.equal(result.mountUnsettled, true)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 1)
  assert.deepEqual(f.pathfinderCalls, [['cancelNow', 'cushion-travel']])
  const summary = JSON.parse(f.logs.find(line => line.startsWith('[cushion-travel] ')).slice('[cushion-travel] '.length))
  assert.equal(summary.cancelReason, 'mode disabled')
})

test('cancellation observes a late mount and dismounts it before releasing the lease', async () => {
  const f = createControllerFixture({
    mountTimeoutMs: 200,
    lateMountGraceMs: 40,
    dismountTimeoutMs: 20
  })
  f.bot.useOn = entity => {
    setTimeout(() => f.controller.abort('mode disabled'), 5)
    setTimeout(() => {
      f.bot.vehicle = entity
      f.bot.emit('mount')
    }, 15)
  }

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'CANCELLED')
  assert.equal(result.cancelReason, 'mode disabled')
  assert.equal(result.dismounted, true)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
  assert.ok(f.controls.some(([state, enabled]) => state === 'sneak' && enabled === true))
})

test('an unresolved cancelled click retains a sticky lease until explicit recovery', { skip: !sharedLeaseSupported }, async () => {
  const clock = { value: 0 }
  const registry = new CushionLeaseRegistry({ ttlMs: 10, now: () => clock.value })
  const f = createControllerFixture({
    registry,
    now: () => clock.value,
    mountTimeoutMs: 200,
    lateMountGraceMs: 5
  })
  f.bot.useOn = () => {
    setTimeout(() => f.controller.abort('task fuse'), 1)
  }

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'CANCELLED')
  assert.equal(result.mountUnsettled, true)
  assert.equal(f.registry.leases.size, 1)
  assert.equal(f.registry.tryAcquire({
    ownerId: 'BotB',
    dimension: 'overworld',
    x: 4,
    y: 64,
    z: 0
  }), null)
  clock.value = 11
  assert.equal(f.registry.prune(), 0)
  assert.equal(f.registry.leases.size, 1)
  assert.equal(f.registry.releaseOwner('bota'), 1)
  assert.equal(f.registry.leases.size, 0)
})

test('a cancelled late mount retains its lease when dismount cannot be confirmed', async () => {
  const f = createControllerFixture({
    mountTimeoutMs: 200,
    lateMountGraceMs: 40,
    dismountTimeoutMs: 2,
    dismountAttempts: 1
  })
  f.bot.useOn = entity => {
    setTimeout(() => f.controller.abort('mode disabled'), 1)
    setTimeout(() => {
      f.bot.vehicle = entity
      f.bot.emit('mount')
    }, 5)
  }
  f.bot.setControlState = (state, enabled) => {
    f.controls.push([state, enabled])
    if (state === 'sneak' && enabled) throw new Error('control packet unavailable')
  }

  await assert.rejects(
    f.controller.approach({ target: { x: 14, y: 64, z: 0 }, maxHops: 1 }),
    error => error.code === 'CUSHION_DISMOUNT_FAILED'
  )

  assert.equal(f.bot.vehicle?.name, 'cushion')
  assert.equal(f.registry.leases.size, 1)
})

test('abort during click pacing prevents the pending click and releases resources', async () => {
  let f
  f = createControllerFixture({
    sleep: async ms => {
      if (ms > 0) f.controller.abort('task fuse')
    }
  })

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 3
  })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'CANCELLED')
  assert.equal(result.hops, 1)
  assert.equal(result.clicks, 1)
  assert.equal(f.clicks(), 1)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
  assert.equal(f.controller.active, null)
})

test('disabling cushion mode during click pacing prevents the pending click', async () => {
  let f
  f = createControllerFixture({
    sleep: async ms => {
      if (ms > 0) f.setEnabled(false)
    }
  })

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 3
  })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'CANCELLED')
  assert.equal(result.hops, 1)
  assert.equal(result.clicks, 1)
  assert.equal(f.clicks(), 1)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
  assert.equal(f.controller.active, null)
})

test('abort is idempotent, preserves the first reason, and wakes one mount wait', async () => {
  const f = createControllerFixture({
    mountTimeoutMs: 200,
    lateMountGraceMs: 200
  })
  let abortResults
  let observedReason
  f.bot.useOn = () => {
    setTimeout(() => {
      const first = f.controller.abort('first reason')
      observedReason = f.controller.active?.cancelledReason
      const second = f.controller.abort('second reason')
      abortResults = [first, second]
    }, 5)
  }

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 1
  })

  assert.deepEqual(abortResults, [true, true])
  assert.equal(observedReason, 'first reason')
  assert.equal(result.reason, 'CANCELLED')
  assert.equal(f.bot.vehicle, null)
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
  const summaries = f.logs.filter(line => typeof line === 'string' && line.startsWith('[cushion-travel] '))
  assert.equal(summaries.length, 1)
  const record = JSON.parse(summaries[0].slice('[cushion-travel] '.length))
  assert.equal(record.outcome, 'disabled')
  assert.equal(record.fallbackPath, true)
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

test('two controllers use an alternative before reusing the contended cushion', { skip: !sharedLeaseSupported }, async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const first = createControllerFixture({ registry, mountTimeoutMs: 30, lateMountGraceMs: 5 })
  const second = createControllerFixture({ registry, botId: 'BotB' })
  for (const fixture of [first, second]) {
    fixture.bot.entities = {
      1: { id: 1, name: 'cushion', position: { x: 6, y: 64, z: 0 } },
      2: { id: 2, name: 'cushion', position: { x: 5, y: 64, z: 1 } }
    }
  }
  const firstClicks = []
  first.bot.useOn = entity => { firstClicks.push(entity.id) }
  const secondDefaultUseOn = second.bot.useOn
  const secondClicks = []
  second.bot.useOn = entity => {
    secondClicks.push(entity.id)
    secondDefaultUseOn(entity)
  }

  const firstRoute = first.controller.approach({ target: { x: 12, y: 64, z: 0 } })
  await new Promise(resolve => setImmediate(resolve))
  const secondRoute = second.controller.approach({ target: { x: 12, y: 64, z: 0 } })
  const secondResult = await secondRoute
  await firstRoute

  assert.deepEqual(firstClicks, [1])
  assert.deepEqual(secondClicks, [2, 1])
  assert.equal(secondResult.outcome, 'exhausted')
  assert.equal(registry.leases.size, 0)
})

test('two bots reuse the only local cushion only after the first confirms dismount', { skip: !sharedLeaseSupported }, async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const first = createControllerFixture({ registry, dismountTimeoutMs: 200, dismountAttempts: 1 })
  const second = createControllerFixture({ registry, botId: 'BotB' })
  const shared = { id: 1, name: 'cushion', position: { x: 6, y: 64, z: 0 } }
  first.bot.entities = { 1: shared }
  second.bot.entities = { 1: { ...shared } }
  const events = []
  let resolveFirstClick
  const firstClicked = new Promise(resolve => { resolveFirstClick = resolve })
  first.bot.useOn = entity => {
    events.push('first-click')
    first.bot.vehicle = entity
    first.bot.entity.position = { ...entity.position }
    first.bot.emit('mount')
    resolveFirstClick()
  }
  first.bot.setControlState = (state, enabled) => {
    first.controls.push([state, enabled])
    if (state === 'sneak' && enabled && first.bot.vehicle) {
      setTimeout(() => {
        first.bot.vehicle = null
        events.push('first-dismount')
        first.bot.emit('dismount')
      }, 20)
    }
  }
  second.bot.useOn = entity => {
    events.push('second-click')
    second.bot.vehicle = entity
    second.bot.entity.position = { ...entity.position }
    second.bot.emit('mount')
  }

  const firstRoute = first.controller.approach({ target: { x: 12, y: 64, z: 0 }, maxHops: 1 })
  await firstClicked
  const secondRoute = second.controller.approach({ target: { x: 12, y: 64, z: 0 }, maxHops: 1 })
  await Promise.all([firstRoute, secondRoute])

  assert.deepEqual(events, ['first-click', 'first-dismount', 'second-click'])
  assert.equal(events.filter(event => event === 'second-click').length, 1)
  assert.equal(registry.leases.size, 0)
})

test('aborting a queued cushion wait leaves no waiter or delayed click', { skip: !sharedLeaseSupported }, async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const first = createControllerFixture({ registry, mountTimeoutMs: 80, lateMountGraceMs: 20 })
  const second = createControllerFixture({ registry, botId: 'BotB' })
  const shared = { id: 1, name: 'cushion', position: { x: 6, y: 64, z: 0 } }
  first.bot.entities = { 1: shared }
  second.bot.entities = { 1: { ...shared } }
  let resolveFirstClick
  const firstClicked = new Promise(resolve => { resolveFirstClick = resolve })
  first.bot.useOn = () => { resolveFirstClick() }
  let secondClicks = 0
  second.bot.useOn = () => { secondClicks++ }

  const firstRoute = first.controller.approach({ target: { x: 12, y: 64, z: 0 }, maxHops: 1 })
  await firstClicked
  const secondRoute = second.controller.approach({ target: { x: 12, y: 64, z: 0 }, maxHops: 1 })
  for (let index = 0; index < 20 && registry.waiterCount() === 0; index++) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(registry.waiterCount(), 1)

  second.controller.abort('task cancelled')
  const secondResult = await secondRoute
  await firstRoute

  assert.equal(secondResult.reason, 'CANCELLED')
  assert.equal(secondResult.clicks, 0)
  assert.equal(secondClicks, 0)
  assert.equal(registry.waiterCount(), 0)
  assert.equal(registry.leases.size, 0)
})

test('a failed dismount blocks the queued bot until the first is explicitly recovered', { skip: !sharedLeaseSupported }, async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const first = createControllerFixture({
    registry,
    dismountTimeoutMs: 2,
    dismountAttempts: 1
  })
  const second = createControllerFixture({ registry, botId: 'BotB' })
  const shared = { id: 1, name: 'cushion', position: { x: 6, y: 64, z: 0 } }
  first.bot.entities = { 1: shared }
  second.bot.entities = { 1: { ...shared } }
  let resolveFirstClick
  const firstClicked = new Promise(resolve => { resolveFirstClick = resolve })
  first.bot.useOn = entity => {
    first.bot.vehicle = entity
    first.bot.entity.position = { ...entity.position }
    first.bot.emit('mount')
    resolveFirstClick()
  }
  first.bot.setControlState = (state, enabled) => {
    first.controls.push([state, enabled])
  }
  let secondClicks = 0
  second.bot.useOn = entity => {
    secondClicks++
    second.bot.vehicle = entity
    second.bot.entity.position = { ...entity.position }
    second.bot.emit('mount')
  }

  const firstRoute = first.controller.approach({ target: { x: 6, y: 64, z: 0 }, maxHops: 1 })
  await firstClicked
  const secondRoute = second.controller.approach({ target: { x: 6, y: 64, z: 0 }, maxHops: 1 })
  for (let index = 0; index < 20 && registry.waiterCount() === 0; index++) {
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.equal(registry.waiterCount(), 1)
  await assert.rejects(firstRoute, error => error.code === 'CUSHION_DISMOUNT_FAILED')

  assert.equal(secondClicks, 0)
  assert.equal(registry.leases.size, 1)
  assert.equal(registry.waiterCount(), 1)

  first.bot.vehicle = null
  first.bot.emit('dismount')
  assert.equal(registry.releaseOwner('bota'), 1)
  const secondResult = await secondRoute

  assert.equal(secondClicks, 1)
  assert.equal(secondResult.outcome, 'arrived')
  assert.equal(registry.leases.size, 0)
  assert.equal(registry.waiterCount(), 0)
})

test('four bots serialize clicks on one shared cushion without overlap', { skip: !sharedLeaseSupported }, async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const fixtures = ['BotA', 'BotB', 'BotC', 'BotD'].map(botId =>
    createControllerFixture({ registry, botId })
  )
  const entity = { id: 1, name: 'cushion', position: { x: 6, y: 64, z: 0 } }
  const clickOrder = []
  let activeOwner = null
  for (const fixture of fixtures) {
    fixture.bot.entities = { 1: { ...entity } }
    fixture.bot.useOn = mounted => {
      assert.equal(activeOwner, null)
      activeOwner = fixture.bot.username.toLowerCase()
      clickOrder.push(activeOwner)
      fixture.bot.vehicle = mounted
      fixture.bot.entity.position = { ...mounted.position }
      fixture.bot.emit('mount')
    }
    fixture.bot.setControlState = (state, enabled) => {
      fixture.controls.push([state, enabled])
      if (state === 'sneak' && enabled && fixture.bot.vehicle) {
        setTimeout(() => {
          activeOwner = null
          fixture.bot.vehicle = null
          fixture.bot.emit('dismount')
        }, 2)
      }
    }
  }

  const results = await Promise.all(fixtures.map(fixture =>
    fixture.controller.approach({ target: { x: 6, y: 64, z: 0 }, maxHops: 1 })
  ))

  assert.deepEqual(clickOrder.sort(), ['bota', 'botb', 'botc', 'botd'])
  assert.ok(results.every(result => result.outcome === 'arrived'))
  assert.equal(registry.leases.size, 0)
  assert.equal(registry.waiterCount(), 0)
})

test('a controller skips a lease lost after planning before its click', async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const first = createControllerFixture({ registry, mountTimeoutMs: 5, lateMountGraceMs: 5 })
  const second = createControllerFixture({ registry, botId: 'BotB', mountTimeoutMs: 30, lateMountGraceMs: 5 })
  const shared = { id: 1, name: 'cushion', position: { x: 6, y: 64, z: 0 } }
  const alternate = { id: 2, name: 'cushion', position: { x: 5, y: 64, z: 1 } }
  first.bot.entities = { 1: shared, 2: alternate }
  second.bot.entities = { 1: { ...shared } }
  let releaseLookAt
  const lookAtPaused = new Promise(resolve => { releaseLookAt = resolve })
  first.bot.lookAt = async () => lookAtPaused
  let firstUsed
  first.bot.useOn = entity => { firstUsed = entity }
  let secondUsed
  let resolveSecondClick
  const secondClicked = new Promise(resolve => { resolveSecondClick = resolve })
  second.bot.useOn = entity => {
    secondUsed = entity
    resolveSecondClick()
  }

  const firstRoute = first.controller.approach({ target: { x: 12, y: 64, z: 0 } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(registry.releaseOwner('bota'), 1)

  const secondRoute = second.controller.approach({ target: { x: 12, y: 64, z: 0 } })
  await secondClicked
  releaseLookAt()

  await firstRoute
  await secondRoute

  assert.equal(secondUsed.id, 1)
  assert.equal(firstUsed.id, 2)
  assert.equal(registry.leases.size, 0)
})

test('a leased closer final cushion is skipped in favor of a farther available cushion', async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const f = createControllerFixture({ registry })
  f.bot.entity.position = { x: 8, y: 64, z: 0 }
  const closer = { id: 1, name: 'cushion', position: { x: 12, y: 64, z: 0 } }
  const farther = { id: 2, name: 'cushion', position: { x: 10, y: 64, z: 0 } }
  f.bot.entities = { [closer.id]: closer, [farther.id]: farther }
  registry.tryAcquire({
    ownerId: 'BotB',
    dimension: 'overworld',
    x: closer.position.x,
    y: closer.position.y,
    z: closer.position.z
  })
  let used
  f.bot.useOn = entity => {
    used = entity
    f.bot.vehicle = entity
    f.bot.entity.position = { ...entity.position }
    f.bot.emit('mount')
  }

  const result = await f.controller.approach({
    target: { x: 14, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(used.id, farther.id)
  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'HOP_LIMIT')
  assert.equal(result.dismounted, true)
})

test('a refreshed cushion entity is rejected before use', async () => {
  const f = createControllerFixture()
  f.bot.lookAt = async () => {
    f.bot.entities[1] = {
      ...f.bot.entities[1],
      position: { ...f.bot.entities[1].position, x: 5 }
    }
  }
  let clicks = 0
  f.bot.useOn = () => { clicks++ }

  const result = await f.controller.approach({ target: { x: 14, y: 64, z: 0 } })

  assert.equal(clicks, 0)
  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'CUSHION_ENTITY_CHANGED')
  assert.equal(f.registry.leases.size, 0)
})

test('a cushion coordinate mutation within interaction radius is rejected before clicking', async () => {
  const f = createControllerFixture()
  f.bot.lookAt = async () => {
    f.bot.entities[1].position.x = 5
  }
  let clicks = 0
  f.bot.useOn = () => { clicks++ }

  const result = await f.controller.approach({ target: { x: 14, y: 64, z: 0 }, maxHops: 1 })

  assert.equal(clicks, 0)
  assert.equal(result.reason, 'CUSHION_ENTITY_CHANGED')
  assert.equal(f.registry.leases.size, 0)
})

test('an in-place cushion id mutation is rejected before clicking', async () => {
  const f = createControllerFixture()
  f.bot.lookAt = async () => {
    const entity = f.bot.entities[1]
    entity.id = 99
  }
  let clicks = 0
  f.bot.useOn = () => { clicks++ }

  const result = await f.controller.approach({ target: { x: 14, y: 64, z: 0 }, maxHops: 1 })

  assert.equal(clicks, 0)
  assert.equal(result.reason, 'CUSHION_ENTITY_CHANGED')
  assert.equal(f.registry.leases.size, 0)
})

test('a cushion mutated during the pacer wait is rejected before clicking and releases its leases', async () => {
  const clock = { value: 0 }
  let mutated = false
  let f
  f = createControllerFixture({
    now: () => clock.value,
    sleep: async ms => {
      clock.value += ms
      if (ms > 0 && !mutated) {
        mutated = true
        f.bot.entities[2].position.x = 7
      }
    }
  })
  f.bot.entities = {
    1: { id: 1, name: 'cushion', position: { x: 4, y: 64, z: 0 } },
    2: { id: 2, name: 'cushion', position: { x: 8, y: 64, z: 0 } },
    3: { id: 3, name: 'cushion', position: { x: 14, y: 64, z: 0 } }
  }
  let clicks = 0
  f.bot.useOn = entity => {
    clicks++
    f.bot.vehicle = entity
    f.bot.entity.position = { ...entity.position }
    f.bot.emit('mount')
  }

  const result = await f.controller.approach({ target: { x: 20, y: 64, z: 0 }, maxHops: 3 })

  assert.equal(mutated, true)
  assert.equal(clicks, 1)
  assert.equal(result.reason, 'CUSHION_ENTITY_CHANGED')
  assert.equal(f.registry.leases.size, 0)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.controller.active, null)
})

test('a late mount is Shift-removed before fallback pathfinding begins', async () => {
  const f = createControllerFixture({
    mountTimeoutMs: 10,
    lateMountGraceMs: 40,
    dismountTimeoutMs: 20
  })
  f.bot.useOn = entity => {
    setTimeout(() => {
      f.bot.vehicle = entity
      f.bot.emit('mount')
    }, 20)
  }

  const result = await f.controller.approach({ target: { x: 14, y: 64, z: 0 } })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'CUSHION_LATE_MOUNT')
  assert.equal(f.bot.vehicle, null)
  assert.ok(f.controls.some(([state, enabled]) => state === 'sneak' && enabled === true))
  assert.equal(f.registry.leases.size, 0)
})

test('duplicate mount events cannot acquire a second lease', async () => {
  const f = createControllerFixture()
  let clicks = 0
  let renewals = 0
  const renew = f.registry.renew.bind(f.registry)
  f.registry.renew = lease => {
    renewals++
    return renew(lease)
  }
  let releaseMountEvents
  let clickStartedResolve
  const clickStarted = new Promise(resolve => { clickStartedResolve = resolve })
  const mountEvents = new Promise(resolve => { releaseMountEvents = resolve })
  f.bot.useOn = entity => {
    clicks++
    clickStartedResolve()
    f.bot.vehicle = entity
    mountEvents.then(() => {
      f.bot.emit('mount')
      f.bot.emit('mount')
      f.bot.entity.position = { ...entity.position }
    })
  }

  const route = f.controller.approach({ target: { x: 14, y: 64, z: 0 }, maxHops: 1 })
  await clickStarted
  releaseMountEvents()
  const result = await route

  assert.equal(result.hops, 1)
  assert.equal(clicks, 1)
  assert.equal(renewals, 1)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
})

test('an unconfirmed Shift dismount throws and retains a sticky shared lease', { skip: !sharedLeaseSupported }, async () => {
  const clock = { value: 0 }
  const registry = new CushionLeaseRegistry({ ttlMs: 10, now: () => clock.value })
  const f = createControllerFixture({ registry, dismountTimeoutMs: 5, dismountAttempts: 2 })
  f.bot.useOn = entity => {
    f.bot.vehicle = entity
    f.bot.entity.position = { ...entity.position }
    f.bot.emit('mount')
  }
  f.bot.setControlState = () => {}
  let inventoryCalls = 0

  await assert.rejects(
    f.controller.approach({ target: { x: 14, y: 64, z: 0 } })
      .then(() => { inventoryCalls++ }),
    error => error.code === 'CUSHION_DISMOUNT_FAILED'
  )
  assert.equal(inventoryCalls, 0)
  assert.equal(f.bot.vehicle?.name, 'cushion')
  assert.equal(f.registry.leases.size, 1)
  assert.equal([...f.registry.leases.values()][0].sticky, true)
  clock.value = 11
  assert.equal(f.registry.prune(), 0)
  assert.equal(f.registry.leases.size, 1)
  assert.equal(f.registry.releaseOwner('bota'), 1)
  assert.equal(f.registry.leases.size, 0)
})

test('a failure to clear sneak after dismount fails closed and retains the lease', async () => {
  const f = createControllerFixture({ dismountAttempts: 1 })
  f.bot.useOn = entity => {
    f.bot.vehicle = entity
    f.bot.entity.position = { ...entity.position }
    f.bot.emit('mount')
  }
  f.bot.setControlState = (state, enabled) => {
    f.controls.push([state, enabled])
    if (state === 'sneak' && enabled && f.bot.vehicle) {
      f.bot.vehicle = null
      f.bot.emit('dismount')
    }
    if (state === 'sneak' && !enabled) throw new Error('control packet unavailable')
  }

  await assert.rejects(
    f.controller.approach({ target: { x: 4, y: 64, z: 0 }, maxHops: 1 }),
    error => error.code === 'CUSHION_DISMOUNT_FAILED' && /clear sneak/.test(error.message)
  )

  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 1)
  assert.equal(f.controller.active, null)
})

test('a failure to enable sneak during dismount is normalized and retains the lease', async () => {
  const f = createControllerFixture({ dismountAttempts: 1 })
  f.bot.useOn = entity => {
    f.bot.vehicle = entity
    f.bot.entity.position = { ...entity.position }
    f.bot.emit('mount')
  }
  f.bot.setControlState = (state, enabled) => {
    f.controls.push([state, enabled])
    if (state === 'sneak' && enabled) throw new Error('control packet unavailable')
  }

  await assert.rejects(
    f.controller.approach({ target: { x: 4, y: 64, z: 0 }, maxHops: 1 }),
    error => error.code === 'CUSHION_DISMOUNT_FAILED' && /Shift dismount failed/.test(error.message)
  )

  assert.equal(f.bot.vehicle?.name, 'cushion')
  assert.equal(f.registry.leases.size, 1)
  assert.equal(f.controller.active, null)
})

test('a retry clears a residual cushion and releases its retained lease before planning', async () => {
  const f = createControllerFixture({ dismountTimeoutMs: 2, dismountAttempts: 1 })
  let allowDismount = false
  f.bot.setControlState = (state, enabled) => {
    f.controls.push([state, enabled])
    f.bot.controlState[state] = enabled
    if (state === 'sneak' && enabled && allowDismount && f.bot.vehicle) {
      f.bot.vehicle = null
      f.bot.emit('dismount')
    }
  }

  await assert.rejects(
    f.controller.approach({ target: { x: 4, y: 64, z: 0 }, maxHops: 1 }),
    error => error.code === 'CUSHION_DISMOUNT_FAILED'
  )
  assert.equal(f.registry.leases.size, 1)

  allowDismount = true
  const result = await f.controller.approach({ target: { ...f.bot.entity.position }, maxHops: 1 })

  assert.equal(result.outcome, 'arrived')
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
})

test('clearing a residual cushion restores sneak enabled before the route', async () => {
  const f = createControllerFixture()
  f.bot.controlState = { sneak: true }
  f.bot.getControlState = state => Boolean(f.bot.controlState[state])
  f.bot.vehicle = { id: 99, name: 'cushion', position: { x: 0, y: 64, z: 0 } }
  f.bot.setControlState = (state, enabled) => {
    f.controls.push([state, enabled])
    f.bot.controlState[state] = enabled
    if (state === 'sneak' && enabled && f.bot.vehicle) {
      f.bot.vehicle = null
      f.bot.emit('dismount')
    }
  }

  const result = await f.controller.approach({
    target: { x: 0, y: 64, z: 0 },
    maxHops: 1
  })

  assert.equal(result.outcome, 'arrived')
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
  assert.equal(f.bot.controlState.sneak, true)
})

test('cleanup refuses to dismount a cushion entity the route never used', async () => {
  const f = createControllerFixture()
  const debug = f.controller.debug.bind(f.controller)
  f.controller.debug = (state, event, fields) => {
    debug(state, event, fields)
    if (event === 'cleanup_start') {
      f.bot.vehicle = { id: 99, name: 'cushion', position: { x: 0, y: 64, z: 0 } }
    }
  }

  await assert.rejects(
    f.controller.approach({ target: { x: 0, y: 64, z: 0 }, maxHops: 1 }),
    error => error.code === 'CUSHION_VEHICLE_CONFLICT'
  )

  assert.equal(f.bot.vehicle?.id, 99)
  assert.deepEqual(f.controls, [])
})

test('an existing non-cushion vehicle fails before the controller changes control state', async () => {
  const f = createControllerFixture()
  f.bot.vehicle = { id: 99, name: 'boat', position: { x: 0, y: 64, z: 0 } }

  await assert.rejects(
    f.controller.approach({ target: { x: 4, y: 64, z: 0 }, maxHops: 1 }),
    error => error.code === 'CUSHION_DISMOUNT_FAILED'
  )

  assert.equal(f.clicks(), 0)
  assert.deepEqual(f.controls, [])
})

test('one bot timeout does not affect another bot lease', async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const otherLease = registry.tryAcquire({
    ownerId: 'bot-b',
    dimension: 'overworld',
    x: 20,
    y: 64,
    z: 0
  })
  const f = createControllerFixture({ registry, mountTimeoutMs: 5, lateMountGraceMs: 5 })
  f.bot.useOn = () => {}

  await f.controller.approach({ target: { x: 14, y: 64, z: 0 } })

  assert.equal(registry.leases.get(otherLease.key)?.id, otherLease.id)
  assert.equal(registry.release(otherLease), true)
})

test('a confirmed mount keeps its sticky lease beyond the legacy ttl', { skip: !sharedLeaseSupported }, async () => {
  const clock = { value: 0 }
  const registry = new CushionLeaseRegistry({ ttlMs: 10, now: () => clock.value })
  const f = createControllerFixture({ registry, now: () => clock.value })
  f.bot.useOn = entity => {
    f.bot.vehicle = entity
    f.bot.entity.position = { ...entity.position }
    f.bot.emit('mount')
    clock.value = 11
  }

  const result = await f.controller.approach({ target: { x: 14, y: 64, z: 0 }, maxHops: 1 })

  assert.equal(result.outcome, 'exhausted')
  assert.equal(result.reason, 'HOP_LIMIT')
  assert.equal(result.hops, 1)
  assert.equal(result.dismounted, true)
  assert.equal(f.bot.vehicle, null)
  assert.equal(f.registry.leases.size, 0)
})

test('释放坐垫租约出现异常仍然清除当前路线，未释放的租约留给恢复', async () => {
  const f = createControllerFixture()
  const release = f.registry.release.bind(f.registry)
  let cleaning = false
  const debug = f.controller.debug.bind(f.controller)
  f.controller.debug = (state, event, fields) => {
    if (event === 'cleanup_start') cleaning = true
    return debug(state, event, fields)
  }
  f.registry.release = lease => {
    if (cleaning) throw new Error('释放租约失败')
    return release(lease)
  }
  await assert.rejects(f.controller.approach({ target: { x: 14, y: 64, z: 0 }, maxHops: 1 }), /释放租约失败/)
  assert.equal(f.controller.active, null)
  assert.equal(f.registry.leases.size, 1)
})
