const test = require('node:test')
const assert = require('node:assert/strict')
const { planToCraftCommand } = require('../../src/craft')
const config = { server: { version: '26.3' } }

test('bed preview exposes compatible plank dependencies without changing selected ingredient quantities', () => {
  const result = planToCraftCommand({ item: 'red_bed', quantity: 3, available: { bamboo_planks: 9, red_wool: 9 }, config, forceCraft: true })
  assert.equal(result.ok, true)
  assert.ok(result.plan.possiblePlankInputs.includes('cherry_planks'))
  assert.ok(result.plan.possiblePlankInputs.includes('bamboo_planks'))
  assert.equal(result.plan.inventoryUses.find(row => row.name === 'bamboo_planks').quantity, 9)
  assert.equal(result.plan.inventoryUses.some(row => row.name === 'cherry_planks'), false)
  assert.deepEqual(result.command.craftSteps, result.plan.craftSteps)
})

test('a species-specific fence cannot depend on unrelated plank recipes', () => {
  const result = planToCraftCommand({ item: 'cherry_fence', quantity: 3, available: { cherry_planks: 4, stick: 2 }, config, forceCraft: true })
  assert.equal(result.ok, true)
  assert.ok((result.plan.possiblePlankInputs || []).every(name => name === 'cherry_planks'))
})

test('non-plank conversions do not gain alternate dependency cycles', () => {
  const result = planToCraftCommand({ item: 'iron_ingot', quantity: 9, available: { iron_block: 1 }, config, forceCraft: true })
  assert.equal(result.ok, true)
  assert.deepEqual(result.plan.possiblePlankInputs || [], [])
})
