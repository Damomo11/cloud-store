'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { cushionLeaseKey } = require('../../src/path/cushion-lease-registry')
const { CushionTravelDiagnostics } = require('../../src/path/cushion-travel-diagnostics')

test('cushion diagnostics distinguish sticky serial leases from expired one-shot leases', () => {
  const bot = {
    username: 'BotB',
    game: { dimension: 'overworld' },
    entity: {
      position: { x: 0, y: 64, z: 0 },
      attributes: { 'player.entity_interaction_range': { value: 6 } }
    },
    entities: {
      1: { id: 1, name: 'cushion', position: { x: 4, y: 64, z: 0 } }
    }
  }
  const key = cushionLeaseKey('overworld', { x: 4, y: 64, z: 0 })
  const registry = {
    leases: new Map([[
      key,
      {
        id: 'sticky-lease',
        ownerId: 'bota',
        key,
        dimension: 'overworld',
        x: 4,
        y: 64,
        z: 0,
        sticky: true,
        expiresAt: 0
      }
    ]])
  }
  const diagnostics = new CushionTravelDiagnostics({
    bot,
    botId: 'botb',
    leaseRegistry: registry,
    isEnabled: () => true,
    interactionRange: 5.2,
    now: () => 1000
  })

  assert.deepEqual(diagnostics.leaseSnapshot(), [{
    id: 'sticky-lease',
    key,
    ownerId: 'bota',
    dimension: 'overworld',
    position: { x: 4, y: 64, z: 0 },
    expiresAt: 0,
    remainingMs: 0,
    sticky: true,
    expired: null
  }])
  const cushion = diagnostics.localCushionSnapshot({
    target: { x: 8, y: 64, z: 0 }
  }).entities.find(entity => entity.key === key)
  assert.equal(cushion.leaseOwner, 'bota')
  assert.equal(cushion.leaseSticky, true)
  assert.equal(cushion.leaseExpired, false)
  assert.equal(cushion.reason, 'leased_by_other_bot')
})

test('cushion diagnostics treat signed negative server entity ids as valid', () => {
  const id = -1055888145
  const bot = {
    username: 'BotA',
    game: { dimension: 'overworld' },
    entity: {
      position: { x: 0, y: 64, z: 0 },
      attributes: { 'player.entity_interaction_range': { value: 6 } }
    },
    entities: {
      [id]: { id, name: 'cushion', position: { x: 4, y: 64, z: 0 } }
    }
  }
  const diagnostics = new CushionTravelDiagnostics({
    bot,
    botId: 'bota',
    leaseRegistry: { leases: new Map() },
    isEnabled: () => true,
    interactionRange: 5.2,
    now: () => 1000
  })

  const [cushion] = diagnostics.localCushionSnapshot({
    target: { x: 8, y: 64, z: 0 }
  }).entities
  assert.equal(cushion.id, id)
  assert.equal(cushion.reason, 'available')
})
