'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { fleetStatus } = require('../src/botFleet')
test('fleet lists disabled accounts, real activity and telemetry without login secrets', () => {
  const accounts = [{ id: 'a', botName: 'One', enabled: true, username: 'private@example.org' }, { id: 'b', botName: 'Two', enabled: false }]
  const states = new Map([['a', { status: 'online', deviceCode: { userCode: 'secret' },
    service: { ready: true, botId: 'one', active: { type: 'craft', username: 'Alice' } },
    bot: { username: 'One', entity: { position: { x: 10, y: 64, z: -1 } }, inventory: { items: () => [{ slot: 10 }] }, health: 18 }
  }]])
  const result = fleetStatus(accounts, states, { queue: [], isWorkerDraining: () => false, craftCapacity: () => 0 },
    [{ botId: 'one', target: 'stone_stairs', quantity: 128, phase: 'crafting', stepIndex: 0, steps: 2 }])
  assert.equal(result.rows.length, 2)
  assert.equal(result.rows[0].target, 'stone_stairs')
  assert.equal(result.rows[0].usedSlots, 1)
  assert.equal(result.rows[1].status, 'disabled')
  assert.doesNotMatch(JSON.stringify(result), /private@example|userCode|secret/)
})
