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
