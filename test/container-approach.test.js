'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const { RaycastIterator } = require('prismarine-world').iterators
const Warehouse = require('../src/warehouse')
const { DEFAULT_CONFIG } = require('../src/config')
const {
  validateContainerApproach,
  normalCandidates,
  cylinderCandidates,
  createGeometryCache,
  context,
  standingAt
} = require('../src/containerApproach')

function fixture ({ origin = new Vec3(12.5, 64, 0.5), cylinder = null, floor = true } = {}) {
  const blocks = new Map()
  const unknown = new Set()
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  if (cylinder) {
    config.warehouse.layoutMode = 'cylinder'
    config.warehouse.cylinder = cylinder
  }
  let blockReads = 0
  const bot = {
    entity: { position: origin, eyeHeight: 1.62, onGround: true, attributes: { 'minecraft:block_interaction_range': { value: 4.5 } } },
    heldItem: null,
    currentWindow: null,
    vehicle: null,
    blockAt (position) {
      blockReads++
      const p = position.floored()
      const key = p.toString()
      if (unknown.has(key)) return null
      return blocks.get(key) || { name: floor && p.y === 63 ? 'stone' : 'air', position: p, boundingBox: floor && p.y === 63 ? 'block' : 'empty', shapes: floor && p.y === 63 ? [[0, 0, 0, 1, 1, 1]] : [] }
    }
  }
  let raycasts = 0
  bot.world = {
    raycast (eye, direction, range) {
      raycasts++
      const iterator = new RaycastIterator(eye, direction, range)
      let cell = iterator.block
      while (cell) {
        const block = bot.blockAt(new Vec3(cell.x, cell.y, cell.z))
        if (block) {
          const hit = iterator.intersect(block.shapes, block.position)
          if (hit && eye.distanceTo(hit.pos) <= range + 1e-6) return { ...block, face: hit.face, intersect: hit.pos }
        }
        cell = iterator.next()
      }
      return null
    }
  }
  const warehouse = new Warehouse(bot, {}, {}, config)
  warehouse.setCushionMovementEnabled(false)
  const traces = []
  warehouse.trace = (phase, event, fields) => traces.push({ phase, event, ...fields })
  const pathGoals = []
  warehouse.gotoWithMovements = async goal => {
    pathGoals.push(goal)
    bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  }
  bot.pathfinder = { getPathTo: () => assert.fail('getPathTo mutates active A*'), setMovements: () => assert.fail('no movement setup in nonmoving API') }
  bot.lookAt = async () => {}
  warehouse.lookAtBlock = async () => {}
  const opens = []
  bot.openContainer = async (block, face, point) => {
    opens.push({ block, face, point })
    return { inventoryStart: 27 }
  }
  const put = (name, x, y, z, shapes = [[0, 0, 0, 1, 1, 1]]) => {
    const block = { name, position: new Vec3(x, y, z), boundingBox: shapes.length ? 'block' : 'empty', shapes }
    blocks.set(block.position.toString(), block)
    return block
  }
  const block = put('barrel', 0, 64, 0)
  const chest = { x: 0, y: 64, z: 0, blockName: 'barrel', chestId: '0,64,0' }
  return { warehouse, bot, config, chest, block, put, unknown, blocks, pathGoals, opens, traces, get raycasts () { return raycasts }, get blockReads () { return blockReads } }
}

test('resolver chooses nearest valid centered feet within click reach, not barrel center or legacy adjacent ring', () => {
  const f = fixture()
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  assert.equal(approach.status, 'ready')
  assert.deepEqual(approach.position, new Vec3(4.5, 64, 0.5))
  assert.equal(approach.distance, 8)
  assert.equal(approach.goal.x, 4)
  assert.deepEqual(approach.click.face, new Vec3(1, 0, 0))
  assert.equal(approach.click.point.x, 1)
  assert.ok(approach.click.point.y > 0.5 && approach.click.point.y < 1)
  assert.equal(f.pathGoals.length, 0)
  assert.equal(f.opens.length, 0)
  assert.deepEqual(f.bot.entity.position, new Vec3(12.5, 64, 0.5))
  const trace = f.traces.find(row => row.event === 'container_approach')
  assert.equal(trace.status, 'ready')
  assert.equal(trace.distance, 8)
  assert.deepEqual(trace.origin, { x: 12.5, y: 64, z: 0.5 })
  assert.deepEqual(trace.target, { x: 4.5, y: 64, z: 0.5 })
})

test('explicit origin controls ordering and distance independently of bot position', () => {
  const f = fixture()
  const approach = f.warehouse.resolveContainerApproach(f.chest, { fromPosition: new Vec3(-12.5, 64, 0.5) })
  assert.equal(approach.status, 'ready')
  assert.deepEqual(approach.position, new Vec3(-3.5, 64, 0.5))
  assert.equal(approach.distance, 9)
  assert.deepEqual(approach.click.face, new Vec3(-1, 0, 0))
})

test('already openable noncentered feet is zero move, including an explicit simulated origin', async () => {
  const f = fixture({ origin: new Vec3(2.3, 64, 0.4) })
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  assert.equal(approach.status, 'ready')
  assert.equal(approach.distance, 0)
  assert.equal(approach.reason, 'already_openable')
  assert.deepEqual(approach.position, f.bot.entity.position)
  await f.warehouse.gotoForContainer({ ...f.chest, approach })
  assert.equal(f.pathGoals.length, 0)
})

test('unloaded support, body and target remain unknown without needing intermediate ray cells', () => {
  for (const unloaded of [new Vec3(2, 63, 0), new Vec3(2, 65, 0), new Vec3(0, 64, 0)]) {
    const f = fixture({ origin: new Vec3(2.5, 64, 0.5) })
    f.unknown.add(unloaded.toString())
    const approach = f.warehouse.resolveContainerApproach(f.chest, { currentOnly: true })
    assert.equal(approach.status, 'unknown')
    assert.equal(approach.distance, Infinity)
    assert.equal(approach.position, null)
  }
  const f = fixture()
  f.unknown.add(new Vec3(3, 64, 0).toString())
  assert.equal(f.warehouse.isStandable(new Vec3(3, 64, 0)), false)
})

test('fallback interaction range keeps legacy lower-floor barrels reachable', () => {
  const f = fixture({ origin: new Vec3(2.5, 64, 0.5) })
  delete f.bot.entity.attributes
  const block = f.put('barrel', 0, 60, 0)
  const chest = { x: 0, y: 60, z: 0, blockName: 'barrel', chestId: '0,60,0' }
  const approach = f.warehouse.resolveContainerApproach(chest, { currentOnly: true })
  assert.equal(approach.status, 'ready')
  assert.equal(approach.click.blockPosition.toString(), block.position.toString())
})

test('live block interaction attributes are not capped at six blocks', () => {
  const f = fixture({ origin: new Vec3(2.5, 64, 0.5) })
  f.bot.entity.attributes = { 'minecraft:block_interaction_range': { value: 8 } }
  f.put('barrel', 0, 58, 0)
  const chest = { x: 0, y: 58, z: 0, blockName: 'barrel', chestId: '0,58,0' }
  assert.equal(f.warehouse.resolveContainerApproach(chest, { currentOnly: true }).status, 'ready')
})

test('a wall does not prevent in-range opening, but distance and body clearance still apply', async () => {
  const f = fixture({ origin: new Vec3(3.5, 64, 0.5) })
  f.put('stone', 1, 64, 0)
  f.put('stone', 1, 65, 0)
  f.bot.world.raycast = () => assert.fail('container interaction must not require line of sight')
  const approach = f.warehouse.resolveContainerApproach(f.chest, { currentOnly: true })
  assert.equal(approach.status, 'ready')
  assert.equal(approach.distance, 0)
  assert.deepEqual(approach.click.blockPosition, f.block.position)
  assert.deepEqual(approach.click.face, new Vec3(1, 0, 0))
  await f.warehouse.openContainerAt({ ...f.chest, approach })
  assert.equal(f.pathGoals.length, 0)
  assert.equal(f.opens.length, 1)
  assert.deepEqual(f.opens[0].point, approach.click.point)
  const distant = fixture()
  assert.equal(distant.warehouse.resolveContainerApproach(distant.chest, { currentOnly: true }).status, 'unreachable')
  const shortReach = fixture({ origin: new Vec3(3.5, 64, 0.5) })
  shortReach.bot.entity.attributes = { 'minecraft:player.block_interaction_range': { value: 2 } }
  assert.equal(shortReach.warehouse.resolveContainerApproach(shortReach.chest, { currentOnly: true }).status, 'unreachable')
  f.put('stone', 3, 65, 0)
  assert.equal(f.warehouse.resolveContainerApproach(f.chest, { currentOnly: true }).status, 'unreachable')
})

test('a barrel enclosed behind walls still selects nearest free feet instead of requiring a visible face', () => {
  const f = fixture()
  for (let x = -1; x <= 1; x++) for (let y = 63; y <= 65; y++) for (let z = -1; z <= 1; z++) {
    if (x !== 0 || y !== 64 || z !== 0) f.put('stone', x, y, z)
  }
  delete f.bot.world.raycast
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  assert.equal(approach.status, 'ready')
  assert.deepEqual(approach.position, new Vec3(4.5, 64, 0.5))
  assert.equal(approach.distance, 8)
})

test('unloaded intermediate cells do not prevent interaction with a loaded target and loaded standing space', () => {
  const f = fixture({ origin: new Vec3(3.5, 64, 0.5) })
  f.unknown.add(new Vec3(1, 65, 0).toString())
  const approach = f.warehouse.resolveContainerApproach(f.chest, { currentOnly: true })
  assert.equal(approach.status, 'ready')
  assert.equal(approach.distance, 0)
})

test('fractional snow feet and raised head clearance reuse snow geometry', async () => {
  const f = fixture()
  const snow = f.put('snow', 4, 64, 0, [[0, 0, 0, 1, 0.375, 1]])
  snow.getProperties = () => ({ layers: 4 })
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  assert.equal(approach.status, 'ready')
  assert.deepEqual(approach.position, new Vec3(4.5, 64.375, 0.5))
  assert.equal(approach.goal.y, 64)
  assert.equal(approach.distance, Math.hypot(8, 0.375))
  const modulePath = require.resolve('../src/warehouseMovements')
  const original = require.cache[modulePath].exports
  const movements = { marker: 'fractional_surface' }
  require.cache[modulePath].exports = () => movements
  try {
    f.bot.pathfinder.getPathFromTo = function * (actualMovements, from, goal) {
      assert.equal(actualMovements, movements)
      const node = { x: 4, y: 64, z: 0, surfaceY: 64.375, plannedSurfaceY: 64.375 }
      assert.equal(goal.isEnd(node), true)
      yield { result: { status: goal.isEnd(node) ? 'success' : 'noPath', path: [node] } }
    }
    const prepared = await f.warehouse.prepareContainerApproach(f.chest, { approach })
    assert.equal(prepared.status, 'ready')
    assert.equal(prepared.pathVerified, true)
    assert.equal(prepared.goal.y, 64)
    assert.equal(prepared.position.y, 64.375)
  } finally {
    require.cache[modulePath].exports = original
  }
  f.put('stone', 4, 66, 0)
  assert.equal(validateContainerApproach(f.warehouse, f.chest, approach).status, 'unreachable')
})

test('unsupported, hazardous and obstructed standing spaces are not ready', () => {
  const noSupport = fixture({ floor: false })
  assert.equal(noSupport.warehouse.resolveContainerApproach(noSupport.chest, { currentOnly: true }).status, 'unreachable')
  const f = fixture({ origin: new Vec3(2.5, 64, 0.5) })
  for (const name of ['magma_block', 'cauldron', 'water_cauldron', 'lava_cauldron', 'powder_snow_cauldron', 'composter', 'hopper', 'shulker_box', 'red_shulker_box']) {
    f.put(name, 2, 63, 0)
    assert.equal(f.warehouse.resolveContainerApproach(f.chest, { currentOnly: true }).status, 'unreachable', name)
  }
  for (const name of ['chest', 'trapped_chest', 'barrel']) {
    f.put(name, 2, 63, 0)
    assert.equal(f.warehouse.resolveContainerApproach(f.chest, { currentOnly: true }).status, 'ready', name)
  }
  const edge = fixture({ origin: new Vec3(2.05, 64, 0.05) })
  edge.put('shulker_box', 1, 63, -1)
  assert.equal(edge.warehouse.resolveContainerApproach(edge.chest, { currentOnly: true }).status, 'unreachable')
  const enclosed = fixture({ origin: new Vec3(3.5, 64, 0.5) })
  enclosed.put('stone', 3, 65, 0)
  assert.equal(enclosed.warehouse.resolveContainerApproach(enclosed.chest, { currentOnly: true }).status, 'unreachable')
})

test('cylinder candidates use the legacy tunnel station independently of interaction reach', () => {
  const f = fixture({ cylinder: { axis: 'x', tunnelCenter: { x: 0, y: 64, z: 2 }, yOffsets: [0] } })
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  assert.equal(approach.status, 'ready')
  assert.equal(approach.position.z, 2.5)
  assert.equal(approach.position.x, 0.5)
  const other = f.warehouse.resolveContainerApproach(f.chest, { fromPosition: new Vec3(-12.5, 64, 2.5) })
  assert.equal(other.position.x, 0.5)
  assert.equal(other.position.z, 2.5)
  const origin = new Vec3(-20.5, 64, 0.5)
  assert.equal(normalCandidates(f.chest, origin)[0].x, -5)
  assert.equal(cylinderCandidates(f.warehouse, f.chest, origin)[0].x, 0)
})

test('production lower barrel coordinates reach the tunnel before a server-confirmed open', async () => {
  const f = fixture({
    origin: new Vec3(-23047.272866075527, -53, -24777.501682079343),
    cylinder: { axis: 'x', tunnelCenter: { y: -53, z: -24778 }, yOffsets: [0, -1, 1] }
  })
  f.bot.blockAt = position => {
    const p = position.floored()
    return f.blocks.get(p.toString()) || {
      name: p.y === -54 ? 'stone' : 'air', position: p,
      boundingBox: p.y === -54 ? 'block' : 'empty',
      shapes: p.y === -54 ? [[0, 0, 0, 1, 1, 1]] : []
    }
  }
  f.put('barrel', -23046, -55, -24784)
  const chest = { x: -23046, y: -55, z: -24784, chestId: '-23046,-55,-24784', blockName: 'barrel' }
  const approach = f.warehouse.resolveContainerApproach(chest)
  assert.equal(approach.status, 'ready')
  assert.deepEqual(approach.position, new Vec3(-23045.5, -53, -24777.5))
  assert.equal(f.opens.length, 0)
  const container = await f.warehouse.openContainerAt({ ...chest, approach })
  assert.equal(container.inventoryStart, 27)
  assert.equal(f.pathGoals.length, 1)
  assert.deepEqual(f.bot.entity.position, approach.position)
  assert.equal(f.opens.length, 1)
  assert.deepEqual(f.opens[0].face, new Vec3(0, 0, 1))
  assert.deepEqual(f.opens[0].point, new Vec3(0.5, 0.5, 0.5))
})

test('cylinder source planning verifies the tunnel path without rejecting vanilla reach or intervening walls', async () => {
  const f = fixture({ cylinder: { axis: 'z', tunnelCenter: { x: 8, y: 64 }, yOffsets: [0] } })
  f.put('stone', 3, 64, 0)
  f.put('stone', 3, 65, 0)
  const modulePath = require.resolve('../src/warehouseMovements')
  const original = require.cache[modulePath].exports
  require.cache[modulePath].exports = () => ({})
  let verified = 0
  try {
    f.bot.pathfinder.getPathFromTo = function * (movements, from, goal) {
      verified++
      assert.deepEqual(from, f.bot.entity.position)
      assert.deepEqual([goal.x, goal.y, goal.z], [8, 64, 0])
      yield { result: { status: 'success' } }
    }
    const prepared = await f.warehouse.prepareContainerApproach(f.chest)
    assert.equal(prepared.status, 'ready')
    assert.equal(prepared.pathVerified, true)
    assert.equal(verified, 1)
    assert.equal(f.pathGoals.length, 0)
    assert.equal(f.opens.length, 0)
    await f.warehouse.openContainerAt({ ...f.chest, approach: prepared })
    assert.equal(f.opens.length, 1)
  } finally {
    require.cache[modulePath].exports = original
  }
})

test('cylinder compatibility still refuses unloaded support, blocked feet and missing barrels', async () => {
  for (const kind of ['unloaded', 'blocked', 'missing']) {
    const f = fixture({ cylinder: { axis: 'x', tunnelCenter: { y: 64, z: 8 }, yOffsets: [0] } })
    if (kind === 'unloaded') f.unknown.add(new Vec3(0, 63, 8).toString())
    if (kind === 'blocked') f.put('stone', 0, 65, 8)
    if (kind === 'missing') f.put('air', 0, 64, 0, [])
    await assert.rejects(f.warehouse.openContainerAt(f.chest), error => error.code.startsWith('CONTAINER_APPROACH_'), kind)
    assert.equal(f.opens.length, 0, kind)
  }
})

test('cylinder approach does not click when movement stops before its tunnel station', async () => {
  const f = fixture({ cylinder: { axis: 'x', tunnelCenter: { y: 64, z: 8 }, yOffsets: [0] } })
  f.warehouse.gotoWithMovements = async () => {}
  await assert.rejects(f.warehouse.openContainerAt(f.chest), error => error.code === 'CONTAINER_APPROACH_UNREACHABLE')
  assert.equal(f.opens.length, 0)
})

test('cylinder opening still fails if the server refuses to return a container window', async () => {
  const f = fixture({ cylinder: { axis: 'x', tunnelCenter: { y: 64, z: 8 }, yOffsets: [0] } })
  f.config.timing.openContainerAttempts = 1
  f.bot.openContainer = async () => null
  await assert.rejects(f.warehouse.openContainerAt(f.chest), /没有收到窗口/)
})

test('cylinder cushion travel still finishes at the selected tunnel station before opening', async () => {
  const f = fixture({ cylinder: { axis: 'x', tunnelCenter: { y: 64, z: 8 }, yOffsets: [0] } })
  f.warehouse.cushionMovementEnabled = true
  const target = new Vec3(0.5, 64, 8.5)
  f.warehouse.cushionTravel = { approach: async options => {
    assert.deepEqual(options.target, target)
    f.bot.entity.position = target.offset(2, 0, 0)
    return { outcome: 'arrived' }
  } }
  await f.warehouse.openContainerAt(f.chest)
  assert.equal(f.pathGoals.length, 1)
  assert.deepEqual(f.bot.entity.position, target)
  assert.equal(f.opens.length, 1)
})

test('cylinder path preflight still rejects a tunnel station with no route', async () => {
  const f = fixture({ cylinder: { axis: 'x', tunnelCenter: { y: 64, z: 8 }, yOffsets: [0] } })
  const modulePath = require.resolve('../src/warehouseMovements')
  const original = require.cache[modulePath].exports
  require.cache[modulePath].exports = () => ({})
  try {
    f.bot.pathfinder.getPathFromTo = function * () { yield { result: { status: 'noPath' } } }
    const prepared = await f.warehouse.prepareContainerApproach(f.chest)
    assert.equal(prepared.status, 'unreachable')
    assert.equal(f.pathGoals.length, 0)
    assert.equal(f.opens.length, 0)
  } finally {
    require.cache[modulePath].exports = original
  }
})

test('shared geometry cache reuses block reads only until explicitly cleared', () => {
  const f = fixture({ origin: new Vec3(3.5, 64, 0.5) })
  const geometryCache = createGeometryCache(f.warehouse)
  const first = context(f.warehouse, { remaining: 100 }, geometryCache)
  assert.equal(standingAt(first, f.bot.entity.position).status, 'ready')
  const reads = f.blockReads
  const second = context(f.warehouse, { remaining: 100 }, geometryCache)
  assert.equal(standingAt(second, f.bot.entity.position).status, 'ready')
  assert.equal(f.blockReads, reads)

  f.put('air', 3, 63, 0, [])
  geometryCache.blocks.clear()
  const refreshed = context(f.warehouse, { remaining: 100 }, geometryCache)
  assert.equal(standingAt(refreshed, f.bot.entity.position).status, 'unreachable')
  assert.ok(f.blockReads > reads)
})

test('shared geometry budget is decremented and exhaustion never produces a center fallback', () => {
  const f = fixture()
  const budget = { remaining: 2 }
  const approach = f.warehouse.resolveContainerApproach(f.chest, { budget })
  assert.equal(budget.remaining, 0)
  assert.equal(approach.status, 'unknown')
  assert.equal(approach.reason, 'budget_exhausted')
  assert.equal(approach.distance, Infinity)
  assert.equal(approach.position, null)
  f.bot.blockAt = () => assert.fail('exhausted shared budget must not inspect world or targets')
  f.warehouse.getContainerOpenCandidates = () => assert.fail('exhausted shared budget must not enumerate targets')
  f.warehouse.isCylinderMode = () => assert.fail('exhausted shared budget must not generate candidates')
  for (let index = 0; index < 1000; index++) {
    assert.equal(f.warehouse.resolveContainerApproach(f.chest, { budget }).reason, 'budget_exhausted')
  }
  const generation = fixture()
  const generationBudget = { remaining: 3 }
  assert.equal(generation.warehouse.resolveContainerApproach(generation.chest, { budget: generationBudget }).reason, 'budget_exhausted')
  assert.equal(generationBudget.remaining, 0)
})

test('same planned feet skip redundant navigation preparation but validate and open each barrel', async () => {
  const f = fixture({ origin: new Vec3(2.5, 64, 0.5) })
  const first = f.warehouse.resolveContainerApproach(f.chest)
  const secondBlock = f.put('barrel', 1, 64, 0)
  const secondChest = { x: 1, y: 64, z: 0, blockName: 'barrel', chestId: '1,64,0' }
  const second = f.warehouse.resolveContainerApproach(secondChest)
  assert.deepEqual(first.position, second.position)

  let validations = 0
  const originalValidate = require('../src/containerApproach').validateContainerApproach
  require('../src/containerApproach').validateContainerApproach = (...args) => {
    validations++
    return originalValidate(...args)
  }
  try {
    await f.warehouse.openContainerAt({ ...f.chest, approach: first })
    await f.warehouse.openContainerAt({ ...secondChest, approach: second })
    assert.equal(f.pathGoals.length, 0)
    assert.equal(f.opens.length, 2)
    assert.equal(validations, 4, 'already-at-feet fast path avoids two redundant validations per barrel')
    assert.equal(f.opens[0].block.position.toString(), f.block.position.toString())
    assert.equal(f.opens[1].block.position.toString(), secondBlock.position.toString())
  } finally {
    require('../src/containerApproach').validateContainerApproach = originalValidate
  }
})

test('same planned feet are rechecked and replan if standing space changed', async () => {
  const f = fixture({ origin: new Vec3(2.5, 64, 0.5) })
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  f.put('stone', 2, 65, 0)
  await f.warehouse.openContainerAt({ ...f.chest, approach })
  assert.equal(f.pathGoals.length, 1)
  assert.notDeepEqual(f.bot.entity.position, approach.position)
  assert.equal(f.opens.length, 1)
})

test('planned descriptor controls movement and exactly the target face/cursor passed to opening', async () => {
  const f = fixture()
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  await f.warehouse.openContainerAt({ ...f.chest, approach })
  assert.equal(f.pathGoals.length, 1)
  assert.deepEqual(f.bot.entity.position, approach.position)
  assert.equal(f.opens.length, 1)
  assert.deepEqual(f.opens[0].face, approach.click.face)
  assert.deepEqual(f.opens[0].point, approach.click.point)
  assert.deepEqual(f.opens[0].block.position, approach.click.blockPosition)
})

test('a still-valid nonnearest planned descriptor is honored rather than silently replanned', async () => {
  const f = fixture({ origin: new Vec3(-12.5, 64, 0.5) })
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  f.bot.entity.position = new Vec3(12.5, 64, 0.5)
  await f.warehouse.gotoForContainer({ ...f.chest, approach })
  assert.equal(f.pathGoals[0].x, -4)
  assert.deepEqual(f.bot.entity.position, approach.position)
})

test('stale planned support re-resolves before moving; changed standing clearance prevents any click', async () => {
  const f = fixture()
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  f.put('air', 4, 63, 0, [])
  await f.warehouse.gotoForContainer({ ...f.chest, approach })
  assert.notDeepEqual(f.bot.entity.position, approach.position)
  const g = fixture({ origin: new Vec3(3.5, 64, 0.5) })
  g.warehouse.lookAtBlock = async () => {
    g.put('stone', 3, 65, 0)
  }
  await assert.rejects(g.warehouse.openContainerAt(g.chest))
  assert.equal(g.opens.length, 0)
})

test('cushion arrived within radius still finishes selected feet via exact residual container goal', async () => {
  const f = fixture()
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  f.warehouse.cushionMovementEnabled = true
  let cushionTarget
  f.warehouse.cushionTravel = { approach: async options => {
    cushionTarget = options.target
    f.bot.entity.position = new Vec3(6.5, 64, 0.5)
    return { outcome: 'arrived' }
  } }
  await f.warehouse.openContainerAt({ ...f.chest, approach })
  assert.deepEqual(cushionTarget, approach.position)
  assert.equal(f.pathGoals.length, 1)
  assert.deepEqual(f.bot.entity.position, approach.position)
  assert.equal(f.opens.length, 1)
})

test('cushion arrival ignores its temporary seat height before container validation', async () => {
  const f = fixture()
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  f.warehouse.cushionMovementEnabled = true
  f.warehouse.cushionTravel = {
    approach: async options => {
      f.bot.entity.position = new Vec3(options.target.x, options.target.y + 0.25, options.target.z)
      return { outcome: 'arrived', fallbackPath: false }
    }
  }
  await f.warehouse.openContainerAt({ ...f.chest, approach })
  assert.equal(f.pathGoals.length, 0)
  assert.equal(f.bot.entity.position.y, approach.position.y + 0.25)
  assert.equal(f.opens.length, 1)
})

test('path ending near barrel but not selected/openable feet cannot click', async () => {
  const f = fixture()
  let calls = 0
  f.warehouse.gotoWithMovements = async () => { calls++; f.bot.entity.position = new Vec3(6.5, 64, 0.5) }
  await assert.rejects(f.warehouse.openContainerAt(f.chest), error => error.code === 'CONTAINER_APPROACH_UNREACHABLE')
  assert.equal(calls, 3)
  assert.equal(f.opens.length, 0)
})

test('failed selected path reselects a different validated stand within a bounded retry', async () => {
  const f = fixture()
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  const goals = []
  f.warehouse.gotoWithMovements = async goal => {
    goals.push(goal)
    if (goals.length === 1) throw new Error('No path to selected stand')
    f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  }
  await f.warehouse.openContainerAt({ ...f.chest, approach })
  assert.equal(goals.length, 2)
  assert.notDeepEqual(goals[0], goals[1])
  assert.equal(f.opens.length, 1)
  assert.ok(f.traces.some(row => row.event === 'container_approach_retry'))
})

test('a mid-tunnel stall rechecks the only station once before opening', async () => {
  const f = fixture({ cylinder: { axis: 'x', tunnelCenter: { y: 64, z: 8 }, yOffsets: [0] } })
  const goals = []
  f.warehouse.gotoWithMovements = async goal => {
    goals.push(goal)
    if (goals.length === 1) {
      f.bot.entity.position = new Vec3(6.5, 63.65, 8.5)
      throw Object.assign(new Error('stalled'), { code: 'PATH_STALLED' })
    }
    f.bot.entity.position = new Vec3(goal.x + 0.5, goal.y, goal.z + 0.5)
  }
  await f.warehouse.openContainerAt(f.chest)
  assert.equal(goals.length, 2)
  assert.deepEqual(goals[0], goals[1])
  assert.equal(f.opens.length, 1)
})

test('exhausting cylinder stands preserves the movement error instead of reporting missing geometry', async () => {
  const f = fixture({ cylinder: { axis: 'x', tunnelCenter: { y: 64, z: 8 }, yOffsets: [0] } })
  const failure = new Error('craft deadline timeout')
  let moves = 0
  f.warehouse.gotoWithMovements = async () => { moves++; throw failure }
  await assert.rejects(f.warehouse.openContainerAt(f.chest), error => error === failure)
  assert.equal(moves, 1)
  assert.equal(f.opens.length, 0)
})

test('feet on a loaded floor cell edge remains already-openable and verifies adjacent support', () => {
  const f = fixture({ origin: new Vec3(2.05, 64, 0.05) })
  const approach = f.warehouse.resolveContainerApproach(f.chest)
  assert.equal(approach.status, 'ready')
  assert.equal(approach.distance, 0)
  f.unknown.add(new Vec3(1, 63, -1).toString())
  assert.equal(f.warehouse.resolveContainerApproach(f.chest, { currentOnly: true }).status, 'unknown')
})

test('huge cylinder offset lists are capped before candidate enumeration', () => {
  const f = fixture({ cylinder: { axis: 'x', tunnelCenter: { y: 64, z: 2 }, yOffsets: Array.from({ length: 100000 }, (_, i) => i) } })
  assert.ok(cylinderCandidates(f.warehouse, f.chest, f.bot.entity.position).length <= 16 * 11)
})

test('sync verifyPath stays nonmoving/unknown while async preparation skips active navigation', async () => {
  const f = fixture()
  const sync = f.warehouse.resolveContainerApproach(f.chest, { verifyPath: true })
  assert.equal(sync.status, 'unknown')
  assert.equal(sync.reason, 'path_verification_required')
  f.bot.pathfinder.goal = { active: true }
  f.bot.pathfinder.getPathFromTo = () => assert.fail('must skip active navigation')
  const prepared = await f.warehouse.prepareContainerApproach(f.chest)
  assert.equal(prepared.status, 'unknown')
  assert.equal(prepared.reason, 'navigation_active')
})

test('async bounded generator verifies shortlisted goal from explicit origin without mutating active A*', async () => {
  const f = fixture()
  const approach = f.warehouse.resolveContainerApproach(f.chest, { fromPosition: new Vec3(-12.5, 64, 0.5) })
  const modulePath = require.resolve('../src/warehouseMovements')
  const original = require.cache[modulePath].exports
  const movements = { marker: 'same_cached_movements' }
  require.cache[modulePath].exports = () => movements
  let calls = 0
  let yielded = false
  const origin = new Vec3(12.5, 64, 0.5)
  try {
    f.bot.pathfinder.getPathFromTo = function * (actualMovements, from, goal, options) {
      calls++
      assert.equal(actualMovements, movements)
      assert.deepEqual(from, origin)
      assert.equal(goal.x, -4)
      assert.ok(options.timeout <= 40)
      assert.equal(options.tickTimeout, 5)
      assert.equal(options.optimizePath, false)
      assert.equal(options.resetEntityIntersects, true)
      setImmediate(() => { yielded = true })
      yield { result: { status: 'partial' } }
      assert.equal(yielded, true)
      yield { result: { status: 'success' } }
    }
    const prepared = await f.warehouse.prepareContainerApproach(f.chest, { fromPosition: origin, approach })
    assert.equal(prepared.status, 'ready')
    assert.deepEqual(prepared.position, approach.position)
    assert.equal(prepared.pathVerified, true)
    assert.equal(calls, 1)
    assert.equal(f.pathGoals.length, 0)
    assert.equal(f.opens.length, 0)
  } finally {
    require.cache[modulePath].exports = original
  }
})

test('repeated path probes reset entity intersections instead of accumulating corridor blockages', async () => {
  const { EventEmitter } = require('node:events')
  const mcData = require('minecraft-data')('1.21.11')
  const Block = require('prismarine-block')(mcData)
  const { pathfinder } = require('mineflayer-pathfinder')
  const containerApproach = require('../src/containerApproach')

  const makeBlock = (name, pos) => {
    const b = new Block(mcData.blocksByName[name].id, mcData.blocksByName[name].defaultState, 0)
    b.position = pos.clone()
    return b
  }

  const bot = Object.assign(new EventEmitter(), {
    version: '1.21.11',
    registry: mcData,
    supportFeature: () => true,
    setControlState: () => {},
    physics: {},
    game: { minY: -64 },
    entity: { position: new Vec3(-23044.45, -53, -24777.49), velocity: new Vec3(0, 0, 0), onGround: true, eyeHeight: 1.62, effects: {} },
    entities: {
      otherBot: { name: 'player', width: 0.6, height: 1.8, position: new Vec3(-23044.52, -53, -24777.45) }
    },
    inventory: { items: () => [] },
    blockAt (position) {
      const p = position.floored()
      if (p.z === -24778 && (p.y === -53 || p.y === -52)) return makeBlock('air', p)
      if (p.x === -23057 && p.y === -48 && p.z === -24776) return makeBlock('barrel', p)
      return makeBlock('stone', p)
    }
  })
  bot.entities.self = bot.entity
  pathfinder(bot)

  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.warehouse.layoutMode = 'cylinder'
  config.warehouse.cylinder = { axis: 'x', tunnelCenter: { x: null, y: null, z: null }, yOffsets: [0, -1, 1] }
  config.timing.pathProbeBudgetMs = 1500
  const warehouse = new Warehouse(bot, {}, {}, config)
  const chest = { chestId: '-23057,-48,-24776', x: -23057, y: -48, z: -24776, blockName: 'barrel' }
  const fromPosition = new Vec3(-23040.5, -53, -24777.5)
  const movements = require('../src/warehouseMovements')(bot)

  for (let i = 0; i < 45; i++) {
    const prepared = await containerApproach.prepareContainerApproach(warehouse, chest, { fromPosition })
    assert.equal(prepared.status, 'ready', `iteration ${i} should stay ready`)
    assert.equal(prepared.reason, 'path_verified')
    assert.equal(prepared.pathVerified, true)
  }
  assert.equal(movements.entityIntersections['-23045,-53,-24778'], 1)
})

test('gotoForContainer waits for the container chunk instead of failing on container_unloaded', async () => {
  // 复现生产 2026-12-22 的失败：跨维度传送回家后区块数据晚于坐标到达，
  // 第一轮 resolve 时容器方块 blockAt 为 null。区块到位后同一次调用应继续
  // 完成走位与开桶，而不是把 container_unloaded 当成硬错误抛给玩家。
  const f = fixture({ origin: new Vec3(4.5, 64, 0.5) })
  f.config.timing.containerChunkWaitMs = 2000
  const target = new Vec3(0, 64, 0).toString()
  f.unknown.add(target)
  setTimeout(() => f.unknown.delete(target), 150)
  await f.warehouse.gotoForContainer(f.chest)
  assert.equal(f.opens.length, 0)
  const retryTrace = f.traces.find(row => row.event === 'container_approach_unloaded_retry')
  assert.ok(retryTrace, 'expected a container_approach_unloaded_retry trace')
  const waitStart = f.traces.find(row => row.event === 'container_chunk_wait_start')
  assert.ok(waitStart, 'expected a container_chunk_wait_start trace')
})

test('gotoForContainer still fails with the original unknown error when the chunk never loads', async () => {
  const f = fixture({ origin: new Vec3(4.5, 64, 0.5) })
  f.config.timing.containerChunkWaitMs = 100
  f.unknown.add(new Vec3(0, 64, 0).toString())
  await assert.rejects(f.warehouse.gotoForContainer(f.chest), error => {
    assert.equal(error.code, 'CONTAINER_APPROACH_UNKNOWN')
    assert.equal(error.approach.reason, 'container_unloaded')
    return true
  })
  assert.equal(f.opens.length, 0)
  const waitEnd = f.traces.find(row => row.event === 'container_chunk_wait_end')
  assert.equal(waitEnd.loaded, false)
})

test('a loaded chunk needs no wait and unknown geometry failures never consume stand exclusions', async () => {
  const f = fixture({ origin: new Vec3(4.5, 64, 0.5) })
  f.config.timing.containerChunkWaitMs = 2000
  // 区块已加载：goto 不应产生任何 chunk 等待 trace，直接成功。
  await f.warehouse.gotoForContainer(f.chest)
  assert.ok(!f.traces.some(row => row.event === 'container_chunk_wait_start'))
  assert.ok(!f.traces.some(row => row.event === 'container_approach_unloaded_retry'))
})

test('openContainerAt retries automatically after the container chunk arrives late', async () => {
  const f = fixture({ origin: new Vec3(3.5, 64, 0.5) })
  f.config.timing.containerChunkWaitMs = 2000
  const target = new Vec3(0, 64, 0).toString()
  f.unknown.add(target)
  setTimeout(() => f.unknown.delete(target), 150)
  const container = await f.warehouse.openContainerAt(f.chest)
  assert.ok(container)
  assert.equal(f.opens.length, 1)
})
