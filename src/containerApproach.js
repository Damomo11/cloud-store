'use strict'

const Vec3 = require('vec3')
const { GoalBlock } = require('mineflayer-pathfinder').goals
const { RaycastIterator } = require('prismarine-world').iterators
const { standingClearanceObstructions, snowCollisionHeight, supportHeightWithSnow } = require('./path/snow-surface')
const { isUnsafeContainerSupport } = require('./path/hollow-container')

const EPSILON = 1e-6
const DEFAULT_BUDGET = 2048
const FACE_VECTORS = [
  [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]
]
const HAZARDS = new Set(['water', 'lava', 'fire', 'soul_fire', 'cactus', 'magma_block', 'sweet_berry_bush', 'powder_snow', 'campfire', 'soul_campfire'])
// Cache immutable offsets only, never origin ordering or loaded-world geometry.
const NORMAL_OFFSETS = []
for (let dy = -5; dy <= 3; dy++) {
  for (let dx = -5; dx <= 5; dx++) {
    for (let dz = -5; dz <= 5; dz++) NORMAL_OFFSETS.push(Object.freeze([dx, dy, dz]))
  }
}
Object.freeze(NORMAL_OFFSETS)

function vector (position) {
  if (!position || !['x', 'y', 'z'].every(key => Number.isFinite(Number(position[key])))) return null
  return new Vec3(Number(position.x), Number(position.y), Number(position.z))
}

function samePosition (a, b) {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.z === b.z)
}

function createGeometryCache (warehouse) {
  return { warehouse, blocks: new Map() }
}

function context (warehouse, budget, geometryCache = null) {
  const allowance = budget && typeof budget === 'object' ? budget : { remaining: DEFAULT_BUDGET }
  if (!Number.isFinite(allowance.remaining)) allowance.remaining = DEFAULT_BUDGET
  const cache = geometryCache?.warehouse === warehouse && geometryCache.blocks instanceof Map
    ? geometryCache.blocks
    : new Map()
  return {
    warehouse,
    budget: allowance,
    exhausted: false,
    geometryCache,
    consume () {
      if (allowance.remaining <= 0) {
        this.exhausted = true
        return false
      }
      allowance.remaining--
      return true
    },
    blockAt (x, y, z) {
      const position = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z))
      const key = position.toString()
      if (!cache.has(key)) {
        try { cache.set(key, warehouse.bot.blockAt(position) || null) } catch { cache.set(key, null) }
      }
      return cache.get(key)
    }
  }
}

function result (status, reason, fields = {}) {
  return { status, position: null, distance: Infinity, reason, ...fields }
}

function shapes (block) {
  if (block?.name === 'snow') {
    const height = snowCollisionHeight(block)
    return height > 0 ? [[0, 0, 0, 1, height, 1]] : []
  }
  if (Array.isArray(block?.shapes)) return block.shapes
  return block?.boundingBox === 'block' ? [[0, 0, 0, 1, 1, 1]] : []
}

function supportingTops (block, x, y, z, centerX, centerZ) {
  if (!block || HAZARDS.has(block.name) || isUnsafeContainerSupport(block)) return []
  return shapes(block)
    .filter(shape => shape[0] + x <= centerX - 0.3 + EPSILON && shape[3] + x >= centerX + 0.3 - EPSILON &&
      shape[2] + z <= centerZ - 0.3 + EPSILON && shape[5] + z >= centerZ + 0.3 - EPSILON && shape[4] > shape[1])
    .map(shape => y + shape[4])
}

// Unlike generic travel's legacy stand check, unknown body/support blocks are
// never air. Use the same fractional snow clearance geometry as warehouse moves.
function standingAt (ctx, position) {
  if (!ctx.consume()) return result('unknown', 'budget_exhausted')
  const x = Math.floor(position.x)
  const z = Math.floor(position.z)
  const y = Math.floor(position.y - EPSILON)
  const below = ctx.blockAt(x, y, z)
  if (!below) return result('unknown', 'support_unloaded')
  const supported = supportingTops(below, x, y, z, position.x, position.z)
    .some(height => Math.abs(height - position.y) < EPSILON)
  if (!supported) {
    // Actual feet may straddle multiple loaded floor cells even though generated
    // candidates are centered. Prove the complete footprint, not just its cell.
    for (let bx = Math.floor(position.x - 0.3 + EPSILON); bx <= Math.floor(position.x + 0.3 - EPSILON); bx++) {
      for (let bz = Math.floor(position.z - 0.3 + EPSILON); bz <= Math.floor(position.z + 0.3 - EPSILON); bz++) {
        const support = ctx.blockAt(bx, y, bz)
        if (!support) return result('unknown', 'support_unloaded')
        const minX = Math.max(bx, position.x - 0.3)
        const maxX = Math.min(bx + 1, position.x + 0.3)
        const minZ = Math.max(bz, position.z - 0.3)
        const maxZ = Math.min(bz + 1, position.z + 0.3)
        const covered = !HAZARDS.has(support.name) && !isUnsafeContainerSupport(support) && shapes(support).some(shape =>
          shape[0] + bx <= minX + EPSILON && shape[3] + bx >= maxX - EPSILON &&
          shape[2] + bz <= minZ + EPSILON && shape[5] + bz >= maxZ - EPSILON &&
          Math.abs(y + shape[4] - position.y) < EPSILON)
        if (!covered) return result('unreachable', 'unsupported_feet')
      }
    }
  }
  let hazardous = false
  const obstructions = standingClearanceObstructions((bx, by, bz) => {
    const block = ctx.blockAt(bx, by, bz)
    if (HAZARDS.has(block?.name)) hazardous = true
    return block
  }, position.x, position.z, position.y)
  if (!obstructions) return result('unknown', 'body_unloaded')
  if (obstructions.length || hazardous) return result('unreachable', 'body_obstructed')
  return { status: 'ready', position }
}

function surfacesAt (ctx, grid) {
  const x = Math.floor(grid.x)
  const y = Math.floor(grid.y)
  const z = Math.floor(grid.z)
  const centerX = x + 0.5
  const centerZ = z + 0.5
  const below = ctx.blockAt(x, y - 1, z)
  const feet = ctx.blockAt(x, y, z)
  if (!below || !feet) return { status: 'unknown', positions: [] }
  const tops = [
    ...supportingTops(below, x, y - 1, z, centerX, centerZ).map(top => supportHeightWithSnow(top, y - 1, feet)),
    ...supportingTops(feet, x, y, z, centerX, centerZ)
  ]
  return {
    status: 'ready',
    positions: [...new Set(tops)].filter(top => top > y - 1 + EPSILON && top < y + 1 - EPSILON)
      .map(top => new Vec3(centerX, top, centerZ))
  }
}

function blockReach (bot) {
  const maxReach = 64
  for (const [name, attribute] of Object.entries(bot.entity?.attributes || {})) {
    if (!/^(?:minecraft:)?(?:(?:player|generic)\.)?block_interaction_range$/.test(name)) continue
    let reach = Number(attribute?.value ?? attribute)
    if (!Number.isFinite(reach)) continue
    const modifiers = Array.isArray(attribute?.modifiers) ? attribute.modifiers : []
    for (const modifier of modifiers) if (Number(modifier.operation) === 0 && Number.isFinite(Number(modifier.amount))) reach += Number(modifier.amount)
    const base = reach
    for (const modifier of modifiers) if (Number(modifier.operation) === 1 && Number.isFinite(Number(modifier.amount))) reach += base * Number(modifier.amount)
    for (const modifier of modifiers) if (Number(modifier.operation) === 2 && Number.isFinite(Number(modifier.amount))) reach *= 1 + Number(modifier.amount)
    return Math.max(0, Math.min(maxReach, reach))
  }
  // Older Mineflayer versions may not expose the live attribute yet. The old
  // bot successfully opened this warehouse's lower barrels from the floor,
  // so 6 is the compatible fallback instead of rejecting them at 4.5.
  return 6
}

function clickFrom (ctx, block, position) {
  if (!ctx.consume()) return result('unknown', 'budget_exhausted')
  if (ctx.warehouse.isCylinderMode()) {
    // Cylinder warehouses are built to open every barrel from the matching
    // tunnel station. Preserve the legacy packet and let the server window
    // confirm reach; vanilla attributes do not describe this server's rules.
    const center = block.position.offset(0.5, 0.5, 0.5)
    const dx = position.x - center.x
    const dz = position.z - center.z
    return {
      status: 'ready',
      click: {
        blockPosition: block.position.clone(),
        face: Math.abs(dx) >= Math.abs(dz) ? new Vec3(dx >= 0 ? 1 : -1, 0, 0) : new Vec3(0, 0, dz >= 0 ? 1 : -1),
        point: new Vec3(0.5, 0.5, 0.5)
      }
    }
  }
  const bot = ctx.warehouse.bot
  const eyeHeight = Number(bot.entity?.eyeHeight)
  const eye = position.offset(0, Number.isFinite(eyeHeight) && eyeHeight > 0 ? eyeHeight : 1.62, 0)
  // This server permits opening containers through walls. Intersect only the
  // target to derive the packet face/cursor; walls still block standing/moving.
  const center = block.position.offset(0.5, 0.5, 0.5)
  const distance = eye.distanceTo(center)
  if (distance < EPSILON) return result('unreachable', 'eye_inside_target')
  if (distance > blockReach(bot) + Math.sqrt(3) / 2) return result('unreachable', 'out_of_reach')
  const direction = center.minus(eye).scaled(1 / distance)
  const iterator = new RaycastIterator(eye, direction, distance + EPSILON)
  const hit = iterator.intersect(shapes(block), block.position)
  const point = vector(hit?.pos)
  const face = FACE_VECTORS[hit?.face]
  if (!point || !face) return result('unknown', 'target_hit_incomplete')
  if (eye.distanceTo(point) > blockReach(bot) - 0.02) return result('unreachable', 'out_of_reach')
  const cursor = point.minus(block.position)
  if (['x', 'y', 'z'].some(axis => cursor[axis] < -EPSILON || cursor[axis] > 1 + EPSILON)) return result('unknown', 'target_hit_invalid')
  for (const axis of ['x', 'y', 'z']) cursor[axis] = Math.max(0, Math.min(1, cursor[axis]))
  return {
    status: 'ready',
    click: { blockPosition: block.position.clone(), face: new Vec3(...face), point: cursor }
  }
}

function targetsFor (ctx, chest) {
  const position = vector(chest)
  if (!position) return result('unknown', 'invalid_container_position')
  const block = ctx.blockAt(position.x, position.y, position.z)
  if (!block) return result('unknown', 'container_unloaded')
  if (!ctx.warehouse.chestNames.has(block.name)) return result('unreachable', 'container_missing')
  return { status: 'ready', blocks: ctx.warehouse.getContainerOpenCandidates(block) }
}

function descriptor (position, origin, click, reason = 'openable_stand') {
  return {
    status: 'ready', position, distance: origin.distanceTo(position), reason,
    // Fractional snow/carpet surfaceY is separate from the A* node's grid Y.
    goal: new GoalBlock(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)),
    click, pathVerified: false
  }
}

function atPosition (ctx, blocks, position, origin) {
  const standing = standingAt(ctx, position)
  if (standing.status !== 'ready') return standing
  if (ctx.warehouse.isCylinderMode()) {
    const axis = ctx.warehouse.cylinderAxis()
    const cross = axis === 'x' ? 'z' : 'x'
    const tunnel = ctx.warehouse.cylinderTunnelCenter(origin)
    // Do not turn server-confirmed interaction into permission to open from
    // anywhere: first reach the same tunnel station as the old cylinder flow.
    if (Math.abs(position[axis] - (blocks[0].position[axis] + 0.5)) > 0.75 ||
      Math.abs(position[cross] - (tunnel[cross] + 0.5)) > 0.75) return result('unreachable', 'cylinder_stand_not_reached')
  }
  let unknown = null
  for (const block of blocks) {
    const click = clickFrom(ctx, block, position)
    if (click.status === 'ready') return descriptor(position, origin, click.click)
    if (click.status === 'unknown') unknown = click.reason
  }
  return result(unknown ? 'unknown' : 'unreachable', unknown || 'no_container_face_in_reach')
}

function generationAllowed (ctx, index) {
  // One budget unit also bounds each batch of at most 32 immutable offsets.
  return !ctx || index % 32 !== 0 || ctx.consume()
}

function potentiallyInReach (ctx, grid) {
  if (!ctx) return true
  const eyeHeight = Number(ctx.warehouse.bot.entity?.eyeHeight) || 1.62
  return ctx.targets.some(block => {
    const dx = grid.x - block.position.x
    const dz = grid.z - block.position.z
    const centerY = block.position.y + 0.5
    const dy = Math.max(0, grid.y - 1 + eyeHeight - centerY, centerY - (grid.y + 1 + eyeHeight))
    return dx * dx + dy * dy + dz * dz <= ctx.maxCenterDistanceSquared
  })
}

function normalCandidates (chest, origin, ctx = null) {
  const grids = []
  for (let index = 0; index < NORMAL_OFFSETS.length; index++) {
    if (!generationAllowed(ctx, index)) return []
    const [dx, dy, dz] = NORMAL_OFFSETS[index]
    const grid = { x: chest.x + dx, y: chest.y + dy, z: chest.z + dz }
    if (potentiallyInReach(ctx, grid)) grids.push(grid)
  }
  return sortCandidates(grids, origin)
}

function cylinderCandidates (warehouse, chest, origin, ctx = null) {
  const axis = warehouse.cylinderAxis()
  const tunnel = warehouse.cylinderTunnelCenter(origin)
  const offsets = warehouse.cylinderConfig().yOffsets
  const ys = Array.isArray(offsets) && offsets.length
    ? offsets.slice(0, 16).map(Number).filter(Number.isFinite).map(Math.floor)
    : [0, -1, 1]
  const grids = []
  let index = 0
  for (const dy of [...new Set(ys)]) {
    if (!generationAllowed(ctx, index++)) return []
    grids.push(axis === 'x'
      ? { x: chest.x, y: tunnel.y + dy, z: tunnel.z }
      : { x: tunnel.x, y: tunnel.y + dy, z: chest.z })
  }
  return sortCandidates(grids, origin)
}

function lowerBound (grid, origin) {
  return Math.hypot(grid.x + 0.5 - origin.x, grid.z + 0.5 - origin.z,
    Math.max(0, grid.y - 1 - origin.y, origin.y - (grid.y + 1)))
}

function sortCandidates (grids, origin) {
  // Compute the origin-dependent bound once, not on every comparison.
  return grids.map(grid => ({ grid, distance: lowerBound(grid, origin) }))
    .sort((a, b) => a.distance - b.distance || a.grid.x - b.grid.x || a.grid.y - b.grid.y || a.grid.z - b.grid.z)
    .map(entry => entry.grid)
}

function resolveContainerApproach (warehouse, chest, options = {}) {
  if (options.budget && Number.isFinite(options.budget.remaining) && options.budget.remaining <= 0) return result('unknown', 'budget_exhausted')
  const origin = vector(options.fromPosition ?? warehouse.bot.entity?.position)
  if (!origin) return result('unknown', 'origin_unavailable')
  const ctx = context(warehouse, options.budget, options.geometryCache)
  const targets = targetsFor(ctx, chest)
  if (targets.status !== 'ready') return targets
  const excluded = options.excluded || new Set()
  const here = atPosition(ctx, targets.blocks, origin, origin)
  if (here.status === 'ready' && !excluded.has(origin.toString())) return { ...here, reason: 'already_openable', pathVerified: true }
  if (options.currentOnly) return here
  if (ctx.exhausted || ctx.budget.remaining <= 0) return result('unknown', 'budget_exhausted')
  ctx.targets = targets.blocks
  ctx.maxCenterDistanceSquared = (blockReach(warehouse.bot) + Math.sqrt(3) / 2) ** 2
  const candidates = warehouse.isCylinderMode()
    ? cylinderCandidates(warehouse, chest, origin, ctx)
    : normalCandidates(chest, origin, ctx)
  if (ctx.exhausted) return result('unknown', 'budget_exhausted')
  let best = null
  let unknown = here.status === 'unknown' ? here.reason : null
  const seen = new Set()
  for (const grid of candidates) {
    if (best && lowerBound(grid, origin) > best.distance + EPSILON) break
    if (!ctx.consume()) return result('unknown', 'budget_exhausted')
    const surfaces = surfacesAt(ctx, grid)
    if (surfaces.status === 'unknown') unknown = 'stand_unloaded'
    for (const position of surfaces.positions) {
      const key = position.toString()
      if (seen.has(key) || excluded.has(key) || (best && origin.distanceTo(position) >= best.distance - EPSILON)) continue
      seen.add(key)
      const candidate = atPosition(ctx, targets.blocks, position, origin)
      if (ctx.exhausted) return result('unknown', 'budget_exhausted')
      if (candidate.status === 'ready') best = candidate
      if (candidate.status === 'unknown') unknown = candidate.reason
    }
  }
  if (best) return options.verifyPath ? result('unknown', 'path_verification_required', { candidate: best }) : best
  return result(unknown ? 'unknown' : 'unreachable', unknown || 'no_openable_stand')
}

function validateContainerApproach (warehouse, chest, approach, options = {}) {
  const origin = vector(options.fromPosition ?? warehouse.bot.entity?.position)
  const position = vector(approach?.position)
  if (approach?.status !== 'ready' || !origin || !position || !approach.click) return result('unknown', 'planned_approach_invalid')
  const ctx = context(warehouse, options.budget, options.geometryCache)
  const targets = targetsFor(ctx, chest)
  if (targets.status !== 'ready') return targets
  const block = targets.blocks.find(block => samePosition(block.position, approach.click.blockPosition))
  if (!block) return result('unreachable', 'planned_click_target_changed')
  const checked = atPosition(ctx, [block], position, origin)
  if (checked.status !== 'ready') return checked
  const plannedPoint = vector(approach.click.point)
  if (!plannedPoint || !samePosition(checked.click.face, approach.click.face) || plannedPoint.distanceTo(checked.click.point) > EPSILON) return result('unreachable', 'planned_click_changed')
  return { ...checked, pathVerified: Boolean(approach.pathVerified) }
}

function navigationActive (warehouse) {
  const pathfinder = warehouse.bot.pathfinder
  return Boolean(warehouse.hasActiveCushionTravel?.() || pathfinder?.goal || pathfinder?.isMoving?.() || pathfinder?.isMining?.() || pathfinder?.isBuilding?.())
}

async function prepareContainerApproach (warehouse, chest, options = {}) {
  if (options.budget && Number.isFinite(options.budget.remaining) && options.budget.remaining <= 0) return result('unknown', 'budget_exhausted')
  let candidate = validateContainerApproach(warehouse, chest, options.approach, options)
  if (candidate.status !== 'ready') candidate = resolveContainerApproach(warehouse, chest, { ...options, verifyPath: false })
  if (options.verifyPath === false || candidate.status !== 'ready' || candidate.distance === 0) return candidate
  const pathfinder = warehouse.bot.pathfinder
  if (typeof pathfinder?.getPathFromTo !== 'function') return result('unknown', 'pathfinder_unavailable')
  if (navigationActive(warehouse)) return result('unknown', 'navigation_active')
  // Lazily obtain the very same cached movements as execution, without installing
  // movements or touching active A*. Only shortlisted callers use this async API.
  const movements = require('./warehouseMovements')(warehouse.bot)
  const origin = vector(options.fromPosition ?? warehouse.bot.entity.position)
  const excluded = new Set()
  const deadline = performance.now() + Math.max(1, Number(warehouse.config?.timing?.pathProbeBudgetMs ?? 40))
  for (let attempt = 0; attempt < 3 && performance.now() < deadline; attempt++) {
    if (navigationActive(warehouse)) return result('unknown', 'navigation_active')
    const generator = pathfinder.getPathFromTo(movements, origin, candidate.goal, {
      timeout: Math.max(1, deadline - performance.now()), tickTimeout: 5, searchRadius: 64,
      optimizePath: false, resetEntityIntersects: true
    })
    let pathStatus = 'partial'
    try {
      while (performance.now() < deadline) {
        const step = generator.next()
        pathStatus = step.value?.result?.status || 'unknown'
        if (step.done || pathStatus !== 'partial') break
        await new Promise(resolve => setImmediate(resolve))
        if (navigationActive(warehouse)) return result('unknown', 'navigation_active')
      }
    } catch {
      return result('unknown', 'path_verification_failed')
    } finally {
      generator.return?.()
    }
    if (pathStatus === 'success') return { ...candidate, pathVerified: true, reason: 'path_verified' }
    if (pathStatus !== 'noPath') return result('unknown', 'path_budget_exhausted')
    excluded.add(candidate.position.toString())
    await new Promise(resolve => setImmediate(resolve))
    candidate = resolveContainerApproach(warehouse, chest, { ...options, verifyPath: false, excluded })
    if (candidate.status !== 'ready') return candidate
  }
  return result('unknown', 'path_shortlist_exhausted')
}

module.exports = {
  resolveContainerApproach,
  validateContainerApproach,
  prepareContainerApproach,
  normalCandidates,
  cylinderCandidates,
  standingAt,
  surfacesAt,
  context,
  createGeometryCache,
  navigationActive
}
