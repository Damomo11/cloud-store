'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
  cushionInteractionDistance,
  DEFAULT_ENTITY_INTERACTION_RANGE,
  resolveCushionInteractionRange
} = require('../../src/path/cushion-interaction-range')

test('cushion interaction range follows the bot attribute and the six-block ceiling', () => {
  const missing = resolveCushionInteractionRange({ entity: {} })
  assert.equal(missing.range, DEFAULT_ENTITY_INTERACTION_RANGE)
  assert.equal(missing.source, 'default')

  const modified = resolveCushionInteractionRange({
    entity: {
      attributes: {
        'minecraft:player.entity_interaction_range': {
          value: 3,
          modifiers: [
            { operation: 0, amount: 1 },
            { operation: 1, amount: 0.5 }
          ]
        }
      }
    }
  })
  assert.equal(modified.range, 6)
  assert.equal(modified.source, 'minecraft:player.entity_interaction_range')

  const configured = resolveCushionInteractionRange({
    entity: { attributes: { 'player.entity_interaction_range': { value: 1 } } }
  }, undefined, 5.2)
  assert.equal(configured.range, 5.2)
  assert.equal(configured.source, 'config')
})

test('cushion interaction distance uses the nearest point of both hitboxes', () => {
  const bot = {
    entity: {
      width: 0.6,
      height: 1.8,
      position: { x: 0, y: 64, z: 0 }
    }
  }
  const adjacent = {
    width: 1,
    height: 0.25,
    position: { x: 1, y: 64, z: 0 }
  }
  const sixBlocksAway = {
    width: 1,
    height: 0.25,
    position: { x: 6, y: 64, z: 0 }
  }
  const cushionWithoutDimensions = {
    name: 'cushion',
    position: { x: 6, y: 64, z: 0 }
  }

  assert.ok(Math.abs(cushionInteractionDistance(bot, adjacent) - 0.2) < 1e-9)
  assert.ok(Math.abs(cushionInteractionDistance(bot, sixBlocksAway) - 5.2) < 1e-9)
  assert.ok(Math.abs(cushionInteractionDistance(bot, cushionWithoutDimensions) - 5.2) < 1e-9)
  assert.equal(cushionInteractionDistance(bot, { position: null }), Number.POSITIVE_INFINITY)
})
