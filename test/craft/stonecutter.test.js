'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Vec3 = require('vec3')
const { attachStonecutter, verifyCut } = require('../../src/craft/stonecutter')
const { planToCraftCommand } = require('../../src/craft')
const registry = require('minecraft-data')('1.21.11')

test('server-filtered button indices include unknown results and stations gate planner routes', () => {
  const pos = new Vec3(3, 64, 0)
  let found = [pos]
  const bot = { registry, _client: new EventEmitter(), entity: { position: pos }, blockAt: () => ({ name: 'stonecutter' }), findBlocks: () => found }
  bot._stonecutter = attachStonecutter(bot, {}, {})
  const stone = registry.itemsByName.stone.id, stairs = registry.itemsByName.stone_stairs.id
  bot._client.emit('tags', { tags: [{ tagType: 'minecraft:item', tags: [{ tagName: 'minecraft:cut', entries: [stone] }] }] })
  bot._client.emit('declare_recipes', { stoneCutterRecipes: [
    { input: { ids: [stone] }, slotDisplay: { type: 'empty' } },
    { input: { ids: [registry.itemsByName.sand.id] }, slotDisplay: { type: 'item', data: stairs } },
    { input: { name: 'minecraft:cut' }, slotDisplay: { type: 'item_stack', data: { itemId: stairs, itemCount: 1 } } }
  ] })
  assert.equal(bot._stonecutter.index('stone', 'stone_stairs', 1), 1)
  const plan = () => planToCraftCommand({ bot, item: 'stone_stairs', quantity: 4, available: { stone: 6 }, forceCraft: true }).command
  assert.match(plan().craftSteps.at(-1).recipeId, /^stonecutting\//)
  found = []
  bot._stonecutter.positions(true)
  assert.doesNotMatch(plan().craftSteps.at(-1).recipeId, /^stonecutting\//)
  bot._client.emit('declare_recipes', { stoneCutterRecipes: [] })
  assert.throws(() => bot._stonecutter.index('stone', 'stone_stairs', 1))
})

test('cut confirmations require the exact output fingerprint, input debit, player slots and cursor', () => {
  const stack = (id, count) => ({ id, count })
  const before = Array(38).fill(null); before[0] = stack('stone', 6); before[1] = stack('slab', 2)
  const after = before.slice(); after[0] = stack('stone', 2); after[30] = stack('slab', 8)
  const check = (slots, cursor) => verifyCut(before, slots, cursor, 'stone', 'slab', 2, s => s.id)
  assert.equal(check(after, null), true)
  assert.equal(check(after, stack('slab', 1)), false)
  after[30] = stack('slab', 6)
  assert.equal(check(after, null), false)
  after[30] = stack('other', 8)
  assert.equal(check(after, null), false)
})
