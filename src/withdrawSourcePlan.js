'use strict'

const EXACT_ACTIONS = 12
const SELECTION_WORK = 400000
const HEURISTIC_EVALUATIONS = 96
const ROUTE_WORK = 12000

function positionOf (value) {
  return [value?.x, value?.y, value?.z].every(Number.isFinite) ? value : null
}

function distance (from, to) {
  return from && to ? Math.hypot(from.x - to.x, from.y - to.y, from.z - to.z) : 0
}

function compareVector (a, b) {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = Number(a[index] || 0) - Number(b[index] || 0)
    if (difference) return difference
  }
  return 0
}

// Approach targets depend on the previous feet position. Do not run a symmetric
// TSP over points picked from the original starting position: that scores a
// different physical interaction route. Cache both legs and complete subsets.
function routePlanner (origin, resolveApproach) {
  const legs = new Map()
  const routes = new Map()
  let work = ROUTE_WORK
  const resolve = (source, fromPosition) => {
    const key = `${source.chestId}|${fromPosition?.x},${fromPosition?.y},${fromPosition?.z}`
    if (!legs.has(key)) legs.set(key, resolveApproach
      ? resolveApproach(source, { fromPosition }) : source.approach)
    return legs.get(key)
  }
  return sources => {
    const points = [...new Map(sources.map(source => [source.chestId, source])).values()]
      .sort((a, b) => a.chestId.localeCompare(b.chestId))
    const key = points.map(source => source.chestId).join('\u0000')
    if (routes.has(key)) return routes.get(key)
    if (!points.length) return { distance: 0, sources: [], exactRoute: true }
    if (points.length === 1) {
      const approach = resolve(points[0], origin)
      const single = approach?.status === 'ready' && positionOf(approach.position)
        ? { distance: distance(origin, approach.position), sources: [{ ...points[0], approach }], exactRoute: true }
        : { distance: Infinity, sources: [], exactRoute: false }
      routes.set(key, single)
      return single
    }
    let best = { distance: Infinity, sources: [], exactRoute: false }
    let routeWork = 1
    for (let index = 2; index <= points.length; index++) routeWork *= index
    routeWork *= points.length
    const exact = points.length <= 6 && routeWork <= work
    const visit = (pending, current, length, route) => {
      if (!pending.length) {
        if (length < best.distance) best = { distance: length, sources: route, exactRoute: exact }
        return
      }
      for (let index = 0; index < pending.length; index++) {
        if (work-- <= 0) return
        const source = pending[index]
        const approach = resolve(source, current)
        if (approach?.status !== 'ready' || !positionOf(approach.position)) continue
        const nextLength = length + distance(current, approach.position)
        if (nextLength >= best.distance) continue
        visit(pending.filter((value, candidate) => candidate !== index), approach.position,
          nextLength, [...route, { ...source, approach }])
      }
    }
    if (exact) visit(points, origin, 0, [])
    else {
      const pending = [...points]
      const route = []
      let current = origin
      let length = 0
      while (pending.length) {
        let chosen = null
        for (let index = 0; index < pending.length; index++) {
          if (work-- <= 0) break
          const approach = resolve(pending[index], current)
          if (approach?.status !== 'ready' || !positionOf(approach.position)) continue
          const cost = distance(current, approach.position)
          if (!chosen || cost < chosen.cost) chosen = { index, approach, cost }
          // Unknown/unreachable legs consume the same work budget as ready.
          if (work <= 0) break
        }
        if (!chosen || work <= 0) break
        const [source] = pending.splice(chosen.index, 1)
        route.push({ ...source, approach: chosen.approach })
        current = chosen.approach.position
        length += chosen.cost
      }
      if (!pending.length) best = { distance: length, sources: route, exactRoute: false }
    }
    routes.set(key, best)
    return best
  }
}

function selectionMetrics (selection, route) {
  const looseChests = new Set()
  let extractionBoxes = 0
  let extractionWork = 0
  for (const allocation of selection.allocations || []) {
    if (allocation.withdrawMode === 'shulker_extract') {
      extractionBoxes += Number(allocation.sourceBoxCount || 0)
      extractionWork += Number(allocation.amount || 0)
    } else {
      for (const source of allocation.sourcePlan?.sources || []) looseChests.add(source.chestId)
    }
  }
  return {
    covered: (selection.coverage || []).reduce((sum, amount) => sum + amount, 0),
    ownerCoverage: selection.ownerCoverage || [],
    wholeCoverage: Number(selection.wholeCoverage || 0),
    opens: looseChests.size + 2 * extractionBoxes,
    distance: route.distance,
    exactRoute: route.exactRoute,
    extractionBoxes,
    extractionWork
  }
}

function compareSelections (left, right) {
  if (!right) return 1
  const a = left.metrics
  const b = right.metrics
  return a.covered - b.covered || compareVector(a.ownerCoverage, b.ownerCoverage) ||
    a.wholeCoverage - b.wholeCoverage || b.opens - a.opens ||
    (a.distance !== b.distance ? b.distance - a.distance : 0) ||
    b.extractionWork - a.extractionWork || right.signature.localeCompare(left.signature)
}

// The selection callback consumes ONE shared owner/key/physical-slot ledger.
// Independent per-demand sums cannot model two contents of one physical box.
function planWithdrawSources ({ actions = [], select, fromPosition = null, jobCount = 1, resolveApproach }) {
  const pool = actions.filter(action => action.source?.approach?.status === 'ready' && positionOf(action.source.approach.position))
    .slice().sort((a, b) => a.id.localeCompare(b.id))
  const routeFor = routePlanner(positionOf(fromPosition), resolveApproach)
  const workPerEvaluation = Math.max(1, pool.length * Math.max(1, jobCount))
  const exact = pool.length <= EXACT_ACTIONS && (1 << pool.length) * workPerEvaluation <= SELECTION_WORK
  let best = null
  let evaluations = 0
  const seen = new Set()
  const evaluate = selected => {
    const signature = selected.map(action => action.id).sort().join('\n')
    if (seen.has(signature)) return
    seen.add(signature)
    evaluations++
    const selection = select(selected)
    if (selection.feasible === false) return
    const route = routeFor((selection.allocations || []).flatMap(allocation => allocation.sourcePlan?.sources || []))
    if (!Number.isFinite(route.distance)) return
    const candidate = { ...selection, route, metrics: selectionMetrics(selection, route), signature }
    if (compareSelections(candidate, best) > 0) best = candidate
  }
  if (exact) {
    for (let mask = 0; mask < (1 << pool.length); mask++) evaluate(pool.filter((action, index) => mask & (1 << index)))
  } else {
    const limit = Math.max(2, Math.min(HEURISTIC_EVALUATIONS, Math.floor(SELECTION_WORK / workPerEvaluation)))
    evaluate(pool)
    const byJob = new Map()
    for (const action of pool) {
      const group = byJob.get(action.jobId) || []
      group.push(action)
      byJob.set(action.jobId, group)
    }
    const rank = action => {
      const coverage = Math.min(action.demand, action.capacity * (action.perBox || 1))
      return [coverage, action.kind === 'extract' ? 2 * Math.ceil(coverage / action.perBox) : 1,
        distance(positionOf(fromPosition), action.source.approach.position)]
    }
    for (const group of byJob.values()) {
      group.sort((a, b) => {
        const x = rank(a)
        const y = rank(b)
        return y[0] - x[0] || x[1] - y[1] || x[2] - y[2] || a.id.localeCompare(b.id)
      })
    }
    for (let rankIndex = 0; rankIndex < 3 && evaluations < limit; rankIndex++) {
      evaluate([...byJob.values()].flatMap(group => [group[rankIndex] || group[0]]))
    }
    for (const group of byJob.values()) {
      for (const action of group.slice(0, 3)) {
        if (evaluations >= limit) break
        evaluate(pool.filter(candidate => candidate.jobId !== action.jobId || candidate === action))
      }
      if (evaluations >= limit) break
    }
    for (const allocation of [...(best?.allocations || [])]) {
      if (evaluations >= limit) break
      const used = new Set((best.allocations || []).map(item => item.sourcePlanId))
      used.delete(allocation.sourcePlanId)
      evaluate(pool.filter(action => used.has(action.id)))
    }
  }
  const reason = exact ? 'exact_action_subsets_shared_greedy_assignment' : 'bounded_shared_source_heuristic'
  const metrics = { ...(best?.metrics || {}), candidates: pool.length, evaluations, exactSelection: exact, assignment: 'shared_greedy' }
  const route = best?.route.sources || []
  const routeByChest = new Map(route.map((source, routeIndex) => [source.chestId, { routeIndex, approach: source.approach }]))
  return {
    ...(best || { allocations: [], coverage: [], ownerCoverage: [] }),
    reason,
    metrics,
    allocations: (best?.allocations || []).map(allocation => ({
      ...allocation,
      sourcePlan: { ...allocation.sourcePlan, reason, metrics,
        sources: allocation.sourcePlan.sources.map(source => ({ ...source, ...routeByChest.get(source.chestId) })) }
    }))
  }
}

function takeSourcePlan (plan, offset, count, extraction = false) {
  const sources = []
  let skip = offset
  let remaining = count
  for (const source of plan?.sources || []) {
    const slots = []
    for (const slot of source.slots || []) {
      const available = Math.max(0, Number(slot.count || 0))
      const skipped = Math.min(skip, available)
      skip -= skipped
      const taken = Math.min(remaining, available - skipped)
      if (taken > 0) slots.push({ ...slot, count: taken })
      remaining -= taken
    }
    const amount = slots.reduce((sum, slot) => sum + slot.count, 0)
    if (amount > 0) sources.push({ ...source, slots, ...(extraction ? { boxCount: amount } : { amount }) })
    if (remaining <= 0) break
  }
  if (remaining > 0) throw new Error('取货固定货源预算不足，已停止分批。')
  return { ...plan, sources }
}

module.exports = { planWithdrawSources, takeSourcePlan }
