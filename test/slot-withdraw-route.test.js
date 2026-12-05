'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { orderWithdrawCandidates } = require('../src/withdrawRoute')

const origin = { x: 0.5, y: 64, z: 0.5 }
const job = (itemKey, remaining = 1, claimAmount = 0, ownerUuid = 'owner') => ({
  allocation: { itemKey, ownerUuid }, remaining, claimAmount
})
const barrel = (chestId, x, entries, z = 0) => ({ chestId, x, y: 64, z, serves: new Map(entries) })
const own = (source, amount = 1) => [source, { own: amount, claim: 0 }]
const ids = route => route.map(row => row.chestId)

function firstCover (route, jobs) {
  const totals = new Map(jobs.map(source => [source, { own: 0, claim: 0 }]))
  for (let index = 0; index < route.length; index++) {
    for (const [source, serve] of route[index].serves) {
      const total = totals.get(source)
      if (!total) continue
      total.own += serve.own
      total.claim += serve.claim
    }
    if (jobs.every(source => {
      const total = totals.get(source)
      return total.own + Math.min(source.claimAmount, total.claim) >= source.remaining - 1e-10
    })) return index + 1
  }
  return Infinity
}

test('two broad-cover barrels beat three attractive partial barrels', () => {
  const jobs = ['a', 'b', 'c', 'd', 'e', 'f'].map(key => job(key))
  const rows = [
    barrel('greedy', 1, [own(jobs[0]), own(jobs[1]), own(jobs[3]), own(jobs[4])]),
    barrel('c-only', 2, [own(jobs[2])]),
    barrel('f-only', 3, [own(jobs[5])]),
    barrel('left', 20, jobs.slice(0, 3).map(source => own(source))),
    barrel('right', 21, jobs.slice(3).map(source => own(source)))
  ]
  const route = orderWithdrawCandidates(rows, origin)
  assert.deepEqual(new Set(ids(route.slice(0, 2))), new Set(['left', 'right']))
  assert.equal(firstCover(route, jobs), 2)
  assert.deepEqual(ids(route.slice(2)), ['greedy', 'c-only', 'f-only'])
})

test('minimum barrel count precedes travel, including fractional capacities', () => {
  const source = job('fraction', 1)
  const rows = [barrel('near-half', 1, [own(source, 0.5)]), barrel('near-rest', 2, [own(source, 0.5)]), barrel('far-full', 100, [own(source)])]
  assert.equal(orderWithdrawCandidates(rows, origin)[0].chestId, 'far-full')
})

test('distance breaks minimum-stop ties using the full open route', () => {
  const a = job('a')
  const b = job('b')
  const rows = [barrel('near-a', -1, [own(a)]), barrel('b', 10, [own(b)]), barrel('route-a', 9, [own(a)])]
  assert.deepEqual(ids(orderWithdrawCandidates(rows, origin)), ['route-a', 'b', 'near-a'])
})

test('global claim cap prevents two barrels spending the same unlocated balance', () => {
  const source = job('item', 10, 4)
  const rows = [
    barrel('claim-1', 1, [[source, { own: 0, claim: 4 }]]),
    barrel('claim-2', 2, [[source, { own: 0, claim: 6 }]]),
    barrel('owned', 20, [own(source, 6)])
  ]
  const route = orderWithdrawCandidates(rows, origin)
  assert.equal(firstCover(route, [source]), 2)
  assert.equal(route.slice(0, 2).some(row => row.chestId === 'owned'), true)
})

test('fractional partial coverage is accumulated and shortages still select useful stock', () => {
  const a = job('a', 0.75)
  const b = job('b', 10)
  const rows = [barrel('quarter', 1, [own(a, 0.25)]), barrel('half', 2, [own(a, 0.5)]), barrel('shortage', 3, [own(b, 2)])]
  assert.deepEqual(new Set(ids(orderWithdrawCandidates(rows, origin).slice(0, 3))), new Set(ids(rows)))
  const tiny = job('tiny', 1e-18)
  assert.equal(orderWithdrawCandidates([barrel('tiny', 1, [own(tiny, 1e-18)]), barrel('empty', 0, [])], origin)[0].chestId, 'tiny')
})

test('ambiguous duplicate owner/item jobs or shared claim stock retain original ordering', () => {
  for (const [a, b] of [[job('same'), job('same')], [job('same', 1, 1, 'alice'), job('same', 1, 1, 'bob')]]) {
    const rows = [barrel('far', 10, [own(a)]), barrel('near', 1, [[b, { own: b.claimAmount ? 0 : 1, claim: b.claimAmount }]])]
    assert.deepEqual(orderWithdrawCandidates(rows, origin), rows)
  }
})

test('different owners with disjoint owned stock remain independently routable', () => {
  const a = job('same', 1, 0, 'alice')
  const b = job('same', 1, 0, 'bob')
  const rows = [barrel('far', 10, [own(a)]), barrel('near', 1, [own(b)])]
  assert.deepEqual(ids(orderWithdrawCandidates(rows, origin)), ['near', 'far'])
})

test('pure helper preserves candidates, jobs, serves, and fallback order', () => {
  const source = Object.freeze({ ...job('a'), allocation: Object.freeze({ itemKey: 'a', ownerUuid: 'owner' }) })
  const far = Object.freeze(barrel('far', 20, [[source, Object.freeze({ own: 1, claim: 0 })]]))
  const empty = Object.freeze(barrel('empty', 0, []))
  const near = Object.freeze(barrel('near', 1, [[source, Object.freeze({ own: 1, claim: 0 })]]))
  const rows = Object.freeze([far, empty, near])
  const before = [...near.serves.entries()]
  const route = orderWithdrawCandidates(rows, Object.freeze({ ...origin }))
  assert.notEqual(route, rows)
  assert.deepEqual(route, [near, far, empty])
  assert.deepEqual(rows, [far, empty, near])
  assert.deepEqual([...near.serves.entries()], before)
  assert.equal(source.remaining, 1)
})

test('large-pool normalized coverage greedy avoids raw-quantity bias and keeps extras', () => {
  const bulk = job('bulk', 1000)
  const rare = job('rare')
  const rows = [barrel('bulk-only', 1, [own(bulk, 1000)]), barrel('broad', 20, [own(bulk, 1000), own(rare)])]
  for (let index = 0; index < 20; index++) rows.push(barrel(`extra-${index}`, index + 2, [own(bulk, 1)]))
  const route = orderWithdrawCandidates(rows, origin)
  assert.equal(route[0].chestId, 'broad')
  assert.deepEqual(route.slice(1), rows.filter(row => row.chestId !== 'broad'))
})

test('large-pool pruning removes a greedy barrel made redundant by later sources', () => {
  const jobs = ['a', 'b', 'c', 'd', 'e', 'f'].map(key => job(key))
  const rows = [
    barrel('greedy', 1, [own(jobs[0]), own(jobs[1]), own(jobs[3]), own(jobs[4])]),
    barrel('left', 10, jobs.slice(0, 3).map(source => own(source))),
    barrel('right', 11, jobs.slice(3).map(source => own(source)))
  ]
  for (let index = 0; index < 12; index++) rows.push(barrel(`extra-${index}`, index + 20, [own(jobs[0], 0.25)]))
  const route = orderWithdrawCandidates(rows, origin)
  assert.deepEqual(new Set(ids(route.slice(0, 2))), new Set(['left', 'right']))
  assert.equal(firstCover(route, jobs), 2)
  assert.equal(route[2].chestId, 'greedy')
})

test('twelve-candidate exact search finds the nearer minimum-stop subset', () => {
  const a = job('a', 3)
  const b = job('b', 3)
  const rows = Array.from({ length: 12 }, (_, index) => barrel(`b${index}`, 12 - index,
    [own(index % 2 ? b : a, 1)]))
  const route = orderWithdrawCandidates(rows, origin)
  assert.equal(firstCover(route, [a, b]), 6)
  assert.deepEqual(new Set(ids(route.slice(0, 6))), new Set(['b6', 'b7', 'b8', 'b9', 'b10', 'b11']))
})

test('bounded large-pool path retains every uniquely necessary source', () => {
  const jobs = Array.from({ length: 350 }, (_, index) => job(`item-${index}`))
  const rows = jobs.map((source, index) => barrel(`barrel-${index}`, index % 20, [own(source)], Math.floor(index / 20)))
  const route = orderWithdrawCandidates(rows, origin)
  assert.equal(route.length, rows.length)
  assert.equal(new Set(route).size, rows.length)
  assert.equal(firstCover(route, jobs), rows.length)
})

test('small exact routes agree with exhaustive minimum-count and distance oracle', () => {
  let seed = 519
  const random = maximum => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % maximum
  }
  for (let iteration = 0; iteration < 16; iteration++) {
    const jobs = [job('a', 3, 1), job('b', 2)]
    const rows = Array.from({ length: 6 }, (_, index) => barrel(`b${index}`, random(15) - 7,
      jobs.map(source => [source, { own: random(3), claim: source.claimAmount ? random(2) : 0 }]), random(15) - 7))
    const targets = jobs.map(source => Math.min(source.remaining,
      rows.reduce((sum, row) => sum + row.serves.get(source).own, 0) + Math.min(source.claimAmount,
        rows.reduce((sum, row) => sum + row.serves.get(source).claim, 0))))
    let bestCount = Infinity
    let bestDistance = Infinity
    const visit = (mask, count, point, travel, owned, claims) => {
      if (jobs.every((source, index) => owned[index] + Math.min(source.claimAmount, claims[index]) >= targets[index])) {
        if (count < bestCount || (count === bestCount && travel < bestDistance)) {
          bestCount = count
          bestDistance = travel
        }
        return
      }
      if (count >= bestCount) return
      for (let index = 0; index < rows.length; index++) {
        if (mask & (1 << index)) continue
        const row = rows[index]
        const next = { x: row.x + 0.5, y: row.y, z: row.z + 0.5 }
        visit(mask | (1 << index), count + 1, next,
          travel + Math.hypot(next.x - point.x, next.y - point.y, next.z - point.z),
          jobs.map((source, jobIndex) => owned[jobIndex] + row.serves.get(source).own),
          jobs.map((source, jobIndex) => claims[jobIndex] + row.serves.get(source).claim))
      }
    }
    visit(0, 0, origin, 0, [0, 0], [0, 0])
    const route = orderWithdrawCandidates(rows, origin)
    let point = origin
    let travel = 0
    const owned = [0, 0]
    const claims = [0, 0]
    let count = 0
    for (const row of route) {
      if (jobs.every((source, index) => owned[index] + Math.min(source.claimAmount, claims[index]) >= targets[index])) break
      count++
      const next = { x: row.x + 0.5, y: row.y, z: row.z + 0.5 }
      travel += Math.hypot(next.x - point.x, next.y - point.y, next.z - point.z)
      point = next
      jobs.forEach((source, index) => {
        owned[index] += row.serves.get(source).own
        claims[index] += row.serves.get(source).claim
      })
    }
    assert.equal(count, bestCount)
    assert.ok(Math.abs(travel - bestDistance) < 1e-8, `${travel} != ${bestDistance}`)
  }
})

test('empty candidates, missing position, zero demand, and invalid amounts stay safe', () => {
  assert.deepEqual(orderWithdrawCandidates([]), [])
  const source = job('a', 0)
  const rows = [barrel('empty', 0, [own(source, Infinity)]), barrel('invalid', NaN, [own(source, -1)])]
  assert.deepEqual(orderWithdrawCandidates(rows), rows)
})
