'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const {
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
})
