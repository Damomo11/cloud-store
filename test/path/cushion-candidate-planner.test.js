'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
  distanceBetween,
  normalizeCushionName,
  planCushionHop
} = require('../../src/path/cushion-candidate-planner')

test('the nearest useful cushion wins and entities beyond the hard radius are ignored', () => {
  const chosen = planCushionHop({
    entities: {
      1: { id: 1, name: 'cushion', position: { x: 1, y: 64, z: 0 } },
      2: { id: 2, name: 'cushion', position: { x: 4, y: 64, z: 0 } },
      3: { id: 3, name: 'minecraft:cushion', position: { x: 7, y: 64, z: 0 } },
      4: { id: 4, name: 'item', position: { x: 2, y: 64, z: 0 } }
    },
    current: { x: 0, y: 64, z: 0 },
    target: { x: 20, y: 64, z: 0 },
    dimension: 'overworld',
    radius: 6
  })

  assert.equal(chosen.entity.id, 2)
  assert.equal(chosen.distance, 4)
  assert.equal(chosen.targetDistance, 16)
  assert.equal(chosen.key, 'overworld|4.00|64.00|0.00')
})

test('the exact six-block boundary is accepted while invalid dimensions and coordinates are rejected', () => {
  const chosen = planCushionHop({
    entities: {
      1: { id: 1, name: 'minecraft:cushion', position: { x: 6, y: 64, z: 0 }, dimension: 'overworld' },
      2: { id: 2, name: 'cushion', position: { x: 6.001, y: 64, z: 0 }, dimension: 'overworld' },
      3: { id: 3, name: 'cushion', position: { x: 5, y: 64, z: 0 }, dimension: 'the_nether' },
      4: { id: 4, name: 'cushion', position: { x: 5, y: Number.POSITIVE_INFINITY, z: 0 }, dimension: 'overworld' },
      5: { id: null, name: 'cushion', position: { x: 5, y: 64, z: 0 }, dimension: 'overworld' }
    },
    current: { x: 0, y: 64, z: 0 },
    target: { x: 20, y: 64, z: 0 },
    dimension: 'overworld',
    radius: 10
  })

  assert.equal(chosen.entity.id, 1)
  assert.equal(chosen.distance, 6)
})

test('candidate selection can use hitbox distance instead of center distance', () => {
  let receivedCurrent = null
  const chosen = planCushionHop({
    entities: {
      1: { id: 1, name: 'cushion', position: { x: 6, y: 64, z: 0 } }
    },
    current: { x: 0, y: 64, z: 0 },
    target: { x: 20, y: 64, z: 0 },
    dimension: 'overworld',
    radius: 5.2,
    distanceToEntity: (entity, current) => {
      receivedCurrent = current
      return entity.position.x - current.x - 0.8
    }
  })

  assert.equal(chosen.entity.id, 1)
  assert.equal(chosen.distance, 6)
  assert.ok(Math.abs(chosen.interactionDistance - 5.2) < 1e-9)
  assert.deepEqual(receivedCurrent, { x: 0, y: 64, z: 0 })
})

test('visited coordinates and unavailable leases are excluded before scoring', () => {
  const visited = new Set(['overworld|5.00|64.00|0.00'])
  const chosen = planCushionHop({
    entities: {
      1: { id: 1, name: 'cushion', position: { x: 5, y: 64, z: 0 } },
      2: { id: 2, name: 'cushion', position: { x: 4, y: 64, z: 0 } },
      3: { id: 3, name: 'cushion', position: { x: 3, y: 64, z: 0 } }
    },
    current: { x: 0, y: 64, z: 0 },
    target: { x: 20, y: 64, z: 0 },
    dimension: 'overworld',
    visited,
    isAvailable: key => key !== 'overworld|4.00|64.00|0.00'
  })

  assert.equal(chosen.entity.id, 3)
})

test('a route does not move to cushions that fail the progress threshold', () => {
  const chosen = planCushionHop({
    entities: {
      1: { id: 1, name: 'cushion', position: { x: 1, y: 65, z: 0 } },
      2: { id: 2, name: 'cushion', position: { x: 0, y: 64, z: 1 } }
    },
    current: { x: 0, y: 64, z: 0 },
    target: { x: 0, y: 64, z: 0 },
    dimension: 'overworld',
    progressEpsilon: 0.05
  })

  assert.equal(chosen, null)
})

test('ties sort by target distance, current distance, then stable coordinates', () => {
  const chosen = planCushionHop({
    entities: {
      1: { id: 30, name: 'cushion', position: { x: 4, y: 64, z: 1 } },
      2: { id: 20, name: 'cushion', position: { x: 4, y: 64, z: -1 } },
      3: { id: 10, name: 'cushion', position: { x: 4, y: 64, z: -1 } }
    },
    current: { x: 0, y: 64, z: 0 },
    target: { x: 20, y: 64, z: 0 },
    dimension: 'overworld'
  })

  assert.equal(chosen.position.z, -1)
  assert.equal(chosen.entity.id, 10)
})

test('dimension keys keep otherwise equal coordinates isolated', () => {
  const overworld = planCushionHop({
    entities: {
      1: { id: 1, name: 'cushion', position: { x: 4, y: 64, z: 0 }, dimension: 'overworld' },
      2: { id: 2, name: 'cushion', position: { x: 5, y: 64, z: 0 }, dimension: 'overworld' }
    },
    current: { x: 0, y: 64, z: 0 },
    target: { x: 20, y: 64, z: 0 },
    dimension: 'overworld'
  })
  const nether = planCushionHop({
    entities: {
      1: { id: 1, name: 'cushion', position: { x: 4, y: 64, z: 0 }, dimension: 'overworld' },
      2: { id: 2, name: 'cushion', position: { x: 5, y: 64, z: 0 }, dimension: 'the_nether' }
    },
    current: { x: 0, y: 64, z: 0 },
    target: { x: 20, y: 64, z: 0 },
    dimension: 'the_nether'
  })

  assert.match(overworld.key, /^overworld\|/)
  assert.match(nether.key, /^the_nether\|/)
  assert.notEqual(overworld.key, nether.key)
})

test('helpers normalize names, distances, zero radius, and invalid positions safely', () => {
  assert.equal(normalizeCushionName('MINECRAFT:CUSHION'), 'cushion')
  assert.equal(normalizeCushionName(' cushion '), 'cushion')
  assert.equal(distanceBetween({ x: 0, y: 0, z: 0 }, { x: 3, y: 4, z: 12 }), 13)
  assert.equal(planCushionHop({
    entities: {
      1: { id: 1, name: 'cushion', position: { x: 1, y: 64, z: 0 } }
    },
    current: { x: 0, y: 64, z: 0 },
    target: { x: 10, y: 64, z: 0 },
    dimension: 'overworld',
    radius: 0
  }), null)
  assert.equal(planCushionHop({
    entities: {},
    current: { x: Number.NaN, y: 64, z: 0 },
    target: { x: 10, y: 64, z: 0 },
    dimension: 'overworld'
  }), null)
})

test('refreshed duplicate local entities select one stable coordinate candidate', () => {
  const refreshed = { id: 7, name: 'cushion', position: { x: 4, y: 64, z: 0 } }
  const entities = {
    7: refreshed,
    9: { id: 9, name: 'cushion', position: { x: 4, y: 64, z: 0 } },
    11: { id: 11, name: 'cushion', position: { x: 8, y: 64, z: 0 } }
  }

  const chosen = planCushionHop({
    entities,
    current: { x: 0, y: 64, z: 0 },
    target: { x: 14, y: 64, z: 0 },
    dimension: 'overworld'
  })

  assert.equal(chosen.entity, refreshed)
  assert.equal(chosen.entity.id, 7)
  assert.equal(chosen.key, 'overworld|4.00|64.00|0.00')
})

test('signed negative server entity ids are valid cushion candidates', () => {
  const id = -1055888145
  const chosen = planCushionHop({
    entities: {
      [id]: { id, name: 'cushion', position: { x: 4, y: 64, z: 0 } }
    },
    current: { x: 0, y: 64, z: 0 },
    target: { x: 20, y: 64, z: 0 },
    dimension: 'overworld'
  })

  assert.equal(chosen.entity.id, id)
  assert.equal(chosen.distance, 4)
  assert.equal(chosen.targetDistance, 16)
})
