'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { DEFAULT_CONFIG } = require('../../src/config')
const {
  CushionLeaseRegistry,
  cushionLeaseKey
} = require('../../src/path/cushion-lease-registry')

test('cushion lease keys disable same-coordinate contention across bots', () => {
  const clock = { value: 1000 }
  const registry = new CushionLeaseRegistry({ ttlMs: 5000, now: () => clock.value })
  const first = registry.tryAcquire({
    ownerId: 'bot-a',
    dimension: 'minecraft:overworld',
    x: 1,
    y: 64,
    z: 2
  })
  const second = registry.tryAcquire({
    ownerId: 'bot-b',
    dimension: 'minecraft:overworld',
    x: 1.004,
    y: 64,
    z: 2
  })

  assert.ok(first)
  assert.equal(second, null)
  assert.equal(first.key, cushionLeaseKey('minecraft:overworld', { x: 1, y: 64, z: 2 }))
  assert.equal(registry.tryAcquire({
    ownerId: 'bot-a',
    dimension: 'minecraft:overworld',
    x: 1,
    y: 64,
    z: 2
  }), first)

  clock.value = 5500
  assert.equal(registry.renew(first), true)
  assert.equal(first.expiresAt, 10500)
})

test('coordinates are isolated by dimension and expired leases can be reclaimed', () => {
  const clock = { value: 0 }
  const registry = new CushionLeaseRegistry({ ttlMs: 100, now: () => clock.value })
  const overworld = registry.tryAcquire({
    ownerId: 'bot-a',
    dimension: 'overworld',
    x: 0,
    y: 64,
    z: 0
  })
  const nether = registry.tryAcquire({
    ownerId: 'bot-b',
    dimension: 'the_nether',
    x: 0,
    y: 64,
    z: 0
  })

  assert.ok(overworld)
  assert.ok(nether)
  assert.notEqual(overworld.key, nether.key)
  assert.equal(registry.release({ ...overworld }), false)
  assert.equal(registry.releaseOwner('bot-a'), 1)
  assert.equal(registry.release(nether), true)

  const expiring = registry.tryAcquire({
    ownerId: 'bot-c',
    dimension: 'overworld',
    x: 9,
    y: 64,
    z: 9
  })
  clock.value = 101
  assert.equal(registry.renew(expiring), false)

  const replacement = registry.tryAcquire({
    ownerId: 'bot-d',
    dimension: 'overworld',
    x: 9,
    y: 64,
    z: 9
  })
  assert.ok(replacement)
  assert.notEqual(replacement.id, expiring.id)
  assert.equal(replacement.ownerId, 'bot-d')
})

test('owner cleanup frees only that bot coordinates for a competing bot', () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const shared = registry.tryAcquire({
    ownerId: 'bot-a',
    dimension: 'overworld',
    x: 6,
    y: 64,
    z: 0
  })
  const botBLease = registry.tryAcquire({
    ownerId: 'bot-b',
    dimension: 'overworld',
    x: 5,
    y: 64,
    z: 1
  })

  assert.ok(shared)
  assert.ok(botBLease)
  assert.equal(registry.tryAcquire({
    ownerId: 'bot-b',
    dimension: 'overworld',
    x: 6,
    y: 64,
    z: 0
  }), null)
  assert.equal(registry.releaseOwner('bot-a'), 1)
  assert.equal(registry.tryAcquire({
    ownerId: 'bot-b',
    dimension: 'overworld',
    x: 5,
    y: 64,
    z: 1
  }), botBLease)
  const reclaimed = registry.tryAcquire({
    ownerId: 'bot-b',
    dimension: 'overworld',
    x: 6,
    y: 64,
    z: 0
  })
  assert.ok(reclaimed)
  assert.equal(reclaimed.ownerId, 'bot-b')
})

test('invalid coordinates are rejected before a lease is registered', () => {
  const registry = new CushionLeaseRegistry()

  assert.throws(() => registry.tryAcquire({
    ownerId: 'bot-a',
    dimension: 'overworld',
    x: Number.NaN,
    y: 64,
    z: 0
  }), /finite/)
  assert.equal(registry.leases.size, 0)
  assert.throws(() => registry.tryAcquire({
    ownerId: '',
    dimension: 'overworld',
    x: 1,
    y: 64,
    z: 0
  }), /owner is required/)
  assert.equal(DEFAULT_CONFIG.travel.cushion.leaseTtlMs, 5000)
})

test('shared cushion acquisitions are granted strictly in FIFO order', async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const request = ownerId => registry.acquire({
    ownerId,
    dimension: 'overworld',
    x: 3,
    y: 64,
    z: 7
  })
  const key = cushionLeaseKey('overworld', { x: 3, y: 64, z: 7 })

  const first = await request('bot-a')
  let secondGranted = false
  let thirdGranted = false
  const secondPromise = request('bot-b').then(lease => {
    secondGranted = true
    return lease
  })
  const thirdPromise = request('bot-c').then(lease => {
    thirdGranted = true
    return lease
  })

  assert.equal(registry.waiterCount(key), 2)
  assert.equal(registry.tryAcquire({
    ownerId: 'bot-d',
    dimension: 'overworld',
    x: 3,
    y: 64,
    z: 7
  }), null)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(secondGranted, false)
  assert.equal(thirdGranted, false)

  assert.equal(registry.release(first), true)
  const second = await secondPromise
  assert.equal(second.ownerId, 'bot-b')
  assert.equal(registry.leases.get(key), second)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(thirdGranted, false)

  assert.equal(registry.release(second), true)
  const third = await thirdPromise
  assert.equal(third.ownerId, 'bot-c')
  assert.equal(registry.leases.get(key), third)
  assert.equal(registry.waiterCount(), 0)
  assert.equal(registry.release(third), true)
})

test('cancelled queue entries never receive a later cushion grant', async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const request = (ownerId, signal = null) => registry.acquire({
    ownerId,
    dimension: 'overworld',
    x: 8,
    y: 64,
    z: 0,
    signal
  })

  const first = await request('bot-a')
  const abort = new AbortController()
  const cancelledPromise = request('bot-b', abort.signal)
  const nextPromise = request('bot-c')
  abort.abort('test cancel')

  assert.equal(await cancelledPromise, null)
  assert.equal(registry.waiterCount(), 1)
  assert.equal(registry.release(first), true)
  const next = await nextPromise
  assert.equal(next.ownerId, 'bot-c')
  assert.equal(registry.release(next), true)
  assert.equal(registry.waiterCount(), 0)
})

test('sticky shared leases require an explicit confirmed release', async () => {
  const clock = { value: 0 }
  const registry = new CushionLeaseRegistry({ ttlMs: 10, now: () => clock.value })
  const first = await registry.acquire({
    ownerId: 'bot-a',
    dimension: 'overworld',
    x: 5,
    y: 64,
    z: 1
  })
  const waiting = registry.acquire({
    ownerId: 'bot-b',
    dimension: 'overworld',
    x: 5,
    y: 64,
    z: 1
  })

  clock.value = 100
  assert.equal(registry.prune(), 0)
  assert.equal(registry.leases.get(first.key), first)
  assert.equal(registry.tryAcquire({
    ownerId: 'bot-c',
    dimension: 'overworld',
    x: 5,
    y: 64,
    z: 1
  }), null)

  assert.equal(registry.release(first), true)
  const second = await waiting
  assert.equal(second.ownerId, 'bot-b')
  assert.equal(second.sticky, true)
  assert.equal(registry.releaseOwner('bot-b'), 1)
  assert.equal(registry.leases.size, 0)
})

test('owner cleanup cancels its queued leases without disturbing other waiters', async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  const request = ownerId => registry.acquire({
    ownerId,
    dimension: 'overworld',
    x: 9,
    y: 64,
    z: 2
  })

  const first = await request('bot-a')
  const cancelledPromise = request('bot-b')
  const nextPromise = request('bot-c')
  assert.equal(registry.releaseOwner('bot-b'), 0)
  assert.equal(await cancelledPromise, null)
  assert.equal(registry.waiterCount(), 1)

  assert.equal(registry.release(first), true)
  const next = await nextPromise
  assert.equal(next.ownerId, 'bot-c')
  assert.equal(registry.release(next), true)
})

test('waiting for a cycle is rejected instead of deadlocking both bots', async () => {
  const registry = new CushionLeaseRegistry({ ttlMs: 5000 })
  await registry.acquire({
    ownerId: 'bot-a',
    dimension: 'overworld',
    x: 1,
    y: 64,
    z: 0
  })
  const second = await registry.acquire({
    ownerId: 'bot-b',
    dimension: 'overworld',
    x: 2,
    y: 64,
    z: 0
  })
  const firstWaiting = registry.acquire({
    ownerId: 'bot-a',
    dimension: 'overworld',
    x: 2,
    y: 64,
    z: 0
  })

  await assert.rejects(
    registry.acquire({
      ownerId: 'bot-b',
      dimension: 'overworld',
      x: 1,
      y: 64,
      z: 0
    }),
    error => error.code === 'CUSHION_LEASE_DEADLOCK'
  )

  assert.equal(registry.releaseOwner('bot-a'), 1)
  assert.equal(await firstWaiting, null)
  assert.equal(registry.release(second), true)
})
