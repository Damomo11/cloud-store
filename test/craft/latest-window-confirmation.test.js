'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { AsyncLocalStorage, AsyncResource } = require('node:async_hooks')
const ItemCatalog = require('../../src/itemCatalog')
const Warehouse = require('../../src/warehouse')
const { createConfirmedWindowClicker } = require('../../src/craft/confirmed-window')
const { createConfirmedDepositor } = require('../../src/craft/confirmed-deposit')
const catalog = new ItemCatalog('1.21.11')
const registry = catalog.mcData
const Item = require('prismarine-item')(registry)
const windows = require('prismarine-windows')('1.21.11')
const notch = value => value ? Item.toNotch(value) : { itemCount: 0 }

function fixture (container = false, { table = false, allowPacking = false, resyncInvalidatedConfirmation = false } = {}) {
  const inventory = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const window = container ? windows.createWindow(5, table ? 'minecraft:crafting' : 'minecraft:generic_9x3', 'Container') : inventory
  const source = container ? window.inventoryStart : 9
  const stone = new Item(registry.itemsByName.stone.id, 1)
  window.updateSlot(source, stone)
  const bot = { registry, supportFeature: registry.supportFeature, inventory, currentWindow: container ? window : null,
    _client: new EventEmitter(), closeWindow: () => { bot.currentWindow = null } }
  bot._client.write = () => {}
  // Model Mineflayer's slot updates without manufacturing carriedItem updates.
  bot._client.on('window_items', packet => {
    if (packet.windowId === window.id && packet.items?.length === window.slots.length) {
      packet.items.forEach((value, slot) => { if (value) window.updateSlot(slot, Item.fromNotch(value)) })
    }
  })
  const events = []
  const click = createConfirmedWindowClicker(bot, catalog, { craft: { confirmTimeoutMs: 200 } },
    (event, details) => events.push({ event, details }),
    { allowContainer: container && !table, allowPacking, resyncInvalidatedConfirmation })
  const slots = window.slots.map(notch)
  const accepted = { windowId: window.id, stateId: 2, items: structuredClone(slots), carriedItem: notch(container ? null : stone) }
  accepted.items[source] = notch(null)
  if (container) accepted.items[0] = Item.toNotch(stone)
  const emit = packet => bot._client.emit('window_items', packet)
  return { bot, window, source, click, accepted, emit, events }
}

for (const foreignStack of [false, true]) {
  test(`confirmed deposit ${foreignStack ? 'still rejects an unrelated stack with no owner' : 'reuses the barrel before ownership is written to the ledger'}`, async () => {
    const f = fixture(true)
    const secondSlot = f.source + 1
    const stone = count => new Item(registry.itemsByName.stone.id, count)
    f.window.updateSlot(secondSlot, stone(64))
    const warehouse = Object.assign(Object.create(Warehouse.prototype), {
      bot: f.bot, catalog, config: { craft: { confirmTimeoutMs: 250 } },
      db: { listSlotOwners: () => new Map() },
      isSlotLeasedByOther: () => false
    })
    const clicks = []
    f.bot._client.write = (_name, packet) => {
      clicks.push(packet.slot)
      const items = f.window.slots.map(notch)
      items[packet.slot] = notch(null)
      items[0] = notch(stone(clicks.length === 1 ? 1 : 64))
      if (clicks.length === 2) items[1] = notch(stone(1))
      f.emit({ ...f.accepted, stateId: clicks.length, items })
    }
    const deposit = createConfirmedDepositor(warehouse, () => {}, f.window, undefined, {
      chestId: '0,64,0', ownerFor: () => 'alice'
    })
    const move = slot => deposit(f.window, { ...f.window.slots[slot], windowSlot: slot })

    assert.equal(await move(f.source), 1)
    if (foreignStack) f.window.updateSlot(2, stone(1))
    assert.equal(await move(secondSlot), foreignStack ? 0 : 64)
    assert.deepEqual(clicks, foreignStack ? [f.source] : [f.source, secondSlot])
  })
}

for (const foreignOnly of [false, true]) {
  test(`deposit confirmation keeps its task lease identity when socket replies outside that task (${foreignOnly ? 'foreign destination rejected' : 'own destination accepted'})`, async t => {
    const f = fixture(true)
    const taskContext = new AsyncLocalStorage()
    const socket = new AsyncResource('test-minecraft-socket')
    t.after(() => socket.emitDestroy())
    const task = {}, peer = {}
    const chestId = '0,64,0'
    f.window.updateSlot(1, new Item(registry.itemsByName.stone.id, 3))
    f.accepted.items[1] = notch(new Item(registry.itemsByName.stone.id, foreignOnly ? 4 : 3))
    if (foreignOnly) f.accepted.items[0] = notch(null)
    f.window.slots[f.source].windowSlot = f.source
    const warehouse = Object.assign(Object.create(Warehouse.prototype), {
      bot: f.bot, catalog, config: { craft: { confirmTimeoutMs: 1000 } },
      warehouseState: { taskContext, barrelSlotLeases: new Map([[chestId, new Map([[task, new Set([0])], [peer, new Set([1])]])]]) },
      containerFreeSpaceFor: () => 64
    })
    f.bot._client.write = () => setImmediate(() => socket.runInAsyncScope(() => f.emit(f.accepted)))
    const result = taskContext.run(task, () => createConfirmedDepositor(warehouse, () => {}, f.window, undefined, { chestId })(f.window, f.window.slots[f.source]))
    if (foreignOnly) await assert.rejects(result, { recoveryRequired: true, uncertainTransfer: true })
    else assert.equal(await result, 1)
    assert.equal(f.bot._client.listenerCount('set_cursor_item'), 0)
  })
}

for (const container of [false, true]) {
  for (const [label, supersede] of [
    ['different full content', f => {
      const items = f.accepted.items.map(value => structuredClone(value))
      items[f.source] = Item.toNotch(new Item(registry.itemsByName.diamond.id, 1))
      f.emit({ ...f.accepted, stateId: 3, items, carriedItem: notch(null) })
    }],
    ['incomplete full content', f => f.emit({ windowId: f.window.id, stateId: 3, items: [] })],
    ['undecodable full content', f => {
      const items = structuredClone(f.accepted.items); items[1] = undefined
      f.emit({ ...f.accepted, stateId: 3, items })
    }],
    ['slot update', f => f.bot._client.emit('set_slot', { windowId: f.window.id, slot: f.source, item: Item.toNotch(new Item(registry.itemsByName.diamond.id, 1)) })],
    ['slot update alias', f => f.bot._client.emit('container_set_slot', { containerId: f.window.id, slot: f.source, item: Item.toNotch(new Item(registry.itemsByName.diamond.id, 1)) })],
    ['cursor update', f => f.bot._client.emit('set_cursor_item', { contents: container ? Item.toNotch(new Item(registry.itemsByName.stone.id, 1)) : notch(null) })],
    ['cursor update alias', f => f.bot._client.emit('container_set_cursor_item', { contents: container ? Item.toNotch(new Item(registry.itemsByName.stone.id, 1)) : notch(null) })]
  ]) {
    test(`${container ? 'deposit' : 'craft'} click cannot reuse a confirmation superseded by ${label}`, async () => {
      const f = fixture(container)
      f.bot._client.write = () => { f.emit(f.accepted); supersede(f) }
      await assert.rejects(f.click(f.window, f.source, 0, container ? 1 : 0, () => {},
        container ? (slots, cursor) => !cursor && !slots[f.source] && slots[0]?.type === registry.itemsByName.stone.id : undefined),
      { recoveryRequired: true })
      if (label === 'different full content') assert.equal(f.window.slots[f.source].name, 'diamond')
      assert.equal(f.bot._client.listenerCount('container_set_slot'), 0)
      assert.equal(f.bot._client.listenerCount('set_cursor_item'), 0)
    })
  }
}

test('a fresh full content response can confirm a click after an intervening slot update', async () => {
  const f = fixture()
  f.bot._client.write = () => {
    f.emit(f.accepted)
    f.bot._client.emit('set_cursor_item', { contents: notch(null) })
    setImmediate(() => f.emit({ ...f.accepted, stateId: 4 }))
  }
  await f.click(f.window, f.source, 0, 0, () => {})
  assert.equal(f.window.slots[f.source], null)
  assert.equal(f.window.selectedItem.name, 'stone')
})

test('a craft click requests one authoritative snapshot after its confirmation is invalidated', async () => {
  const f = fixture(false, { resyncInvalidatedConfirmation: true })
  const writes = []
  f.bot._client.write = (name, packet) => {
    writes.push({ name, packet })
    if (packet.slot !== -1) {
      setImmediate(() => {
        f.emit(f.accepted)
        f.bot._client.emit('set_cursor_item', { contents: notch(null) })
      })
    } else {
      setImmediate(() => f.emit({ ...f.accepted, stateId: 4 }))
    }
  }

  await f.click(f.window, f.source, 0, 0, () => {})

  assert.equal(writes.length, 2)
  assert.deepEqual(writes[1], {
    name: 'window_click',
    packet: {
      windowId: f.window.id,
      stateId: -1,
      slot: -1,
      mouseButton: 0,
      mode: 0,
      changedSlots: [],
      cursorItem: null
    }
  })
  const confirmed = f.events.find(entry => entry.event === 'executor.window_click_confirmed').details
  assert.equal(confirmed.resyncRequestCount, 1)
  assert.ok(confirmed.resyncRequestedMs >= 0)
})

test('a craft click never sends more than one authoritative snapshot request', async () => {
  const f = fixture(false, { resyncInvalidatedConfirmation: true })
  let resyncWrites = 0
  f.bot._client.write = (name, packet) => {
    if (packet.slot === -1) resyncWrites++
    setImmediate(() => {
      f.emit(f.accepted)
      f.bot._client.emit('set_cursor_item', { contents: notch(null) })
      if (packet.slot === -1) f.bot._client.emit('set_cursor_item', { contents: notch(null) })
    })
  }

  await assert.rejects(f.click(f.window, f.source, 0, 0, () => {}), { recoveryRequired: true })

  assert.equal(resyncWrites, 1)
  const timeout = f.events.find(entry => entry.event === 'executor.window_confirmation_timeout').details
  assert.equal(timeout.resyncRequestCount, 1)
})

test('an asynchronous response burst also invalidates an earlier matching full content', async () => {
  const f = fixture()
  f.bot._client.write = () => setImmediate(() => {
    f.emit(f.accepted)
    f.emit({ ...f.accepted, stateId: 3, carriedItem: notch(null) })
  })
  await assert.rejects(f.click(f.window, f.source, 0, 0, () => {}), { recoveryRequired: true })
})

test('a placement click accepts the server-derived crafting preview update', async () => {
  const f = fixture(true, { table: true })
  const preview = Item.toNotch(new Item(registry.itemsByName.cherry_button.id, 1))
  f.accepted.carriedItem = Item.toNotch(new Item(registry.itemsByName.stone.id, 1))
  f.bot._client.write = () => setImmediate(() => {
    f.emit(f.accepted)
    f.bot._client.emit('set_slot', { windowId: f.window.id, slot: 0, item: preview })
    f.bot._client.emit('container_set_slot', { containerId: f.window.id, slot: 0, item: preview })
  })

  await f.click(f.window, f.source, 0, 0, () => {})

  assert.equal(f.window.slots[f.source], null)
  assert.equal(f.window.selectedItem.name, 'stone')
  assert.ok(f.events.some(entry => entry.event === 'executor.window_click_confirmed'))
})

test('a placement click accepts an unchanged offhand refresh after full confirmation', async () => {
  const f = fixture(true, { table: true, resyncInvalidatedConfirmation: true })
  f.accepted.carriedItem = Item.toNotch(new Item(registry.itemsByName.stone.id, 1))
  f.bot._client.write = () => {
    f.emit(f.accepted)
    f.bot._client.emit('set_slot', { windowId: 0, slot: 45, item: Item.toNotch(null) })
  }

  await f.click(f.window, f.source, 0, 0, () => {})

  assert.equal(f.window.slots[f.source], null)
  assert.equal(f.window.selectedItem.name, 'stone')
  assert.ok(f.events.some(entry => entry.event === 'executor.window_click_confirmed'))
  assert.equal(f.events.some(entry => entry.event === 'executor.window_confirmation_invalidated'), false)
})

test('a recovery deposit click accepts an unchanged offhand refresh after full confirmation', async () => {
  const f = fixture(true, { resyncInvalidatedConfirmation: true })
  f.bot._client.write = () => {
    f.emit(f.accepted)
    f.bot._client.emit('set_slot', { windowId: 0, slot: 45, item: Item.toNotch(null) })
  }

  await f.click(f.window, f.source, 0, 1, () => {},
    (slots, cursor) => !cursor && !slots[f.source] && slots[0]?.name === 'stone')

  assert.equal(f.window.slots[f.source], null)
  assert.ok(f.events.some(entry => entry.event === 'executor.window_click_confirmed'))
  assert.equal(f.events.some(entry => entry.event === 'executor.window_confirmation_invalidated'), false)
})

for (const [label, event, packet] of [
  ['direct inventory', 'set_slot', { windowId: -2, slot: 40, item: notch(null) }],
  ['player inventory', 'set_player_inventory', { slotId: 40, contents: notch(null) }]
]) {
  test(`a placement click accepts an unchanged ${label} offhand refresh`, async () => {
    const f = fixture(true, { table: true })
    f.accepted.carriedItem = Item.toNotch(new Item(registry.itemsByName.stone.id, 1))
    f.bot._client.write = () => {
      f.emit(f.accepted)
      f.bot._client.emit(event, packet)
    }

    await f.click(f.window, f.source, 0, 0, () => {})

    assert.ok(f.events.some(entry => entry.event === 'executor.window_click_confirmed'))
    assert.equal(f.events.some(entry => entry.event === 'executor.window_confirmation_invalidated'), false)
  })
}

test('a placement click rejects an offhand change before a later matching full confirmation', async () => {
  const f = fixture(true, { table: true })
  const offhand = new Item(registry.itemsByName.stone.id, 1)
  f.bot.inventory.updateSlot(45, offhand)
  f.accepted.carriedItem = Item.toNotch(offhand)
  f.bot._client.write = () => {
    f.bot._client.emit('set_slot', { windowId: 0, slot: 45, item: notch(null) })
    f.emit(f.accepted)
  }

  await assert.rejects(f.click(f.window, f.source, 0, 0, () => {}), { recoveryRequired: true })
})

test('a changed offhand in a player refresh cannot be hidden by a later matching click confirmation', async () => {
  const f = fixture(true, { table: true })
  const offhand = new Item(registry.itemsByName.stone.id, 1)
  f.bot.inventory.updateSlot(45, offhand)
  f.accepted.carriedItem = Item.toNotch(offhand)
  f.bot._client.write = () => {
    f.emit(playerRefresh(f))
    f.emit(f.accepted)
  }

  await assert.rejects(f.click(f.window, f.source, 0, 0, () => {}), { recoveryRequired: true })
})

for (const [label, item] of [
  ['changed', notch(null)],
  ['malformed', { itemCount: 0, unexpected: true }]
]) {
  test(`a placement click rejects a ${label} offhand refresh after full confirmation`, async () => {
    const f = fixture(true, { table: true })
    const offhand = new Item(registry.itemsByName.stone.id, 1)
    f.bot.inventory.updateSlot(45, offhand)
    f.accepted.carriedItem = Item.toNotch(offhand)
    f.bot._client.write = () => {
      f.emit(f.accepted)
      f.bot._client.emit('set_slot', { windowId: 0, slot: 45, item })
    }

    await assert.rejects(f.click(f.window, f.source, 0, 0, () => {}), { recoveryRequired: true })
  })
}

test('a player refresh preserves click confirmation when the occupied offhand is unchanged', async () => {
  const f = fixture(true, { table: true })
  const offhand = new Item(registry.itemsByName.stone.id, 1)
  f.bot.inventory.updateSlot(45, offhand)
  f.accepted.carriedItem = Item.toNotch(offhand)
  const update = playerRefresh(f)
  update.items[45] = Item.toNotch(offhand)
  f.bot._client.write = () => {
    f.emit(f.accepted)
    f.emit(update)
  }

  await f.click(f.window, f.source, 0, 0, () => {})

  assert.ok(f.events.some(entry => entry.event === 'executor.window_click_confirmed'))
})

test('a player refresh accepts a component-padded empty offhand value', async () => {
  const f = fixture(true, { table: true })
  f.accepted.carriedItem = Item.toNotch(new Item(registry.itemsByName.stone.id, 1))
  const update = playerRefresh(f)
  update.items[45] = Item.toNotch(null)
  f.bot._client.write = () => {
    f.emit(f.accepted)
    f.emit(update)
  }

  await f.click(f.window, f.source, 0, 0, () => {})

  assert.ok(f.events.some(entry => entry.event === 'executor.window_click_confirmed'))
})

test('a placement click still rejects a changed inventory slot after confirmation', async () => {
  const f = fixture(true, { table: true })
  f.bot._client.write = () => setImmediate(() => {
    f.emit(f.accepted)
    f.bot._client.emit('set_player_inventory', {
      slotId: 9,
      contents: Item.toNotch(new Item(registry.itemsByName.diamond.id, 1))
    })
  })

  await assert.rejects(f.click(f.window, f.source, 0, 0, () => {}), { recoveryRequired: true })
})

for (const [label, supersede] of [
  ['nonempty cursor', (f, packet) => f.emit({ ...packet, stateId: 3, carriedItem: Item.toNotch(new Item(registry.itemsByName.stone.id, 1)) })],
  ['incomplete content', f => f.emit({ windowId: 0, items: [] })],
  ['cursor delta', f => f.bot._client.emit('set_cursor_item', { contents: Item.toNotch(new Item(registry.itemsByName.stone.id, 1)) })]
]) {
  test(`close confirmation waits for fresh evidence after ${label}`, async () => {
    const f = fixture()
    const packet = { windowId: 0, stateId: 2, items: f.window.slots.map(notch), carriedItem: notch(null) }
    f.bot._client.write = () => { f.emit(packet); supersede(f, packet) }
    assert.equal(await f.click.close(f.window), false)
  })
}

test('close can accept a fresh full response after a superseding cursor delta', async () => {
  const f = fixture()
  const packet = { windowId: 0, stateId: 2, items: f.window.slots.map(notch), carriedItem: notch(null) }
  f.bot._client.write = () => {
    f.emit(packet)
    f.bot._client.emit('set_cursor_item', { contents: Item.toNotch(new Item(registry.itemsByName.stone.id, 1)) })
    setImmediate(() => f.emit({ ...packet, stateId: 4 }))
  }
  assert.equal(await f.click.close(f.window), true)
  assert.equal(f.bot._client.listenerCount('set_cursor_item'), 0)
})

test('close confirmation accepts an unchanged occupied offhand', async () => {
  const f = fixture(true, { table: true })
  const offhand = new Item(registry.itemsByName.stone.id, 1)
  f.bot.inventory.updateSlot(45, offhand)
  const packet = { windowId: 0, stateId: 2, items: f.window.slots.map(notch), carriedItem: notch(null) }
  packet.items[45] = Item.toNotch(offhand)
  f.bot._client.write = () => f.emit(packet)

  assert.equal(await f.click.close(f.window), true)
})

test('close confirmation rejects a changed occupied offhand in the full response', async () => {
  const f = fixture(true, { table: true })
  f.bot.inventory.updateSlot(45, new Item(registry.itemsByName.stone.id, 1))
  const packet = { windowId: 0, stateId: 2, items: f.window.slots.map(notch), carriedItem: notch(null) }
  f.bot._client.write = () => f.emit(packet)

  assert.equal(await f.click.close(f.window), false)
})

test('close confirmation cannot accept an offhand change hidden by a later full response', async () => {
  const f = fixture(true, { table: true })
  f.bot.inventory.updateSlot(45, new Item(registry.itemsByName.stone.id, 1))
  const packet = { windowId: 0, stateId: 2, items: f.window.slots.map(notch), carriedItem: notch(null) }
  f.bot._client.write = () => {
    f.bot._client.emit('set_player_inventory', { slotId: 40, contents: notch(null) })
    f.emit(packet)
  }

  assert.equal(await f.click.close(f.window), false)
})

for (const container of [false, true]) {
  test(`${container ? 'deposit' : 'craft'} accepts identical deltas following a full confirmation`, async () => {
    const f = fixture(container)
    f.bot._client.write = () => setImmediate(() => {
      f.emit(f.accepted)
      f.bot._client.emit('set_slot', { windowId: f.window.id, slot: f.source, item: notch(null) })
      f.bot._client.emit('container_set_slot', { containerId: f.window.id, slot: f.source, item: notch(null) })
      f.bot._client.emit('set_player_inventory', { slotId: 9, contents: notch(null) })
      f.bot._client.emit('set_slot', { windowId: -2, slot: 9, item: notch(null) })
      f.bot._client.emit('set_slot', { windowId: -1, slot: -1, item: f.accepted.carriedItem })
      f.bot._client.emit('set_cursor_item', { contents: f.accepted.carriedItem })
      f.bot._client.emit('container_set_cursor_item', { contents: f.accepted.carriedItem })
    })
    await f.click(f.window, f.source, 0, container ? 1 : 0, () => {},
      container ? (slots, cursor) => !cursor && !slots[f.source] && slots[0]?.name === 'stone' : undefined)
    assert.equal(f.window.slots[f.source], null)
    assert.equal(f.window.selectedItem?.name || null, container ? null : 'stone')
  })
}

test('an identical delta cannot restore a confirmation invalidated by a changed player slot', async () => {
  const f = fixture(true)
  f.bot._client.write = () => {
    f.emit(f.accepted)
    f.bot._client.emit('set_player_inventory', { slotId: 9, contents: Item.toNotch(new Item(registry.itemsByName.diamond.id, 1)) })
    f.bot._client.emit('set_player_inventory', { slotId: 9, contents: notch(null) })
  }
  await assert.rejects(f.click(f.window, f.source, 0, 1, () => {}, slots => !slots[f.source]), { recoveryRequired: true })
})

function playerRefresh (f) {
  return { windowId: 0, stateId: 3, carriedItem: structuredClone(f.accepted.carriedItem),
    items: [...Array.from({ length: 9 }, () => notch(null)), ...structuredClone(f.accepted.items.slice(-36)), notch(null)] }
}

for (const table of [false, true]) {
  test(`${table ? 'workbench' : 'craft return'} keeps a full click confirmation across an identical player refresh`, async () => {
    const f = fixture(true, { table })
    f.bot._client.write = () => setImmediate(() => { f.emit(f.accepted); f.emit(playerRefresh(f)) })
    await f.click(f.window, f.source, 0, 1, () => {}, (slots, cursor) => !cursor && !slots[f.source] && slots[0]?.name === 'stone')
    assert.equal(f.window.slots[0].name, 'stone')
    assert.equal(f.bot.inventory.slots[9], null)
  })
}

for (const [label, supersede] of [
  ['changed item, even if followed by a duplicate', f => {
    const update = playerRefresh(f)
    update.items[9] = Item.toNotch(new Item(registry.itemsByName.stone.id, 1))
    f.emit(update)
    f.emit(playerRefresh(f))
  }],
  ['missing cursor', f => {
    const update = playerRefresh(f)
    delete update.carriedItem
    f.emit(update)
  }],
  ['occupied offhand', f => {
    const update = playerRefresh(f)
    update.items[45] = Item.toNotch(new Item(registry.itemsByName.stone.id, 1))
    f.emit(update)
  }],
  ['changed cursor', f => f.emit({ ...playerRefresh(f), carriedItem: Item.toNotch(new Item(registry.itemsByName.stone.id, 1)) })]
]) {
  test(`a full player refresh cannot preserve click confirmation with ${label}`, async () => {
    const f = fixture(true)
    f.bot._client.write = () => { f.emit(f.accepted); supersede(f) }
    await assert.rejects(f.click(f.window, f.source, 0, 1, () => {}, slots => !slots[f.source]), { recoveryRequired: true })
  })
}

test('packing container clicks still invalidate confirmation on a player refresh', async () => {
  const f = fixture(true, { allowPacking: true })
  f.bot._client.write = () => { f.emit(f.accepted); f.emit(playerRefresh(f)) }
  await assert.rejects(f.click(f.window, f.source, 0, 1, () => {}, slots => !slots[f.source]), { recoveryRequired: true })
})

test('a component-only change supersedes a confirmation', async () => {
  const f = fixture()
  const renamed = new Item(registry.itemsByName.stone.id, 1)
  renamed.components = [{ type: 'custom_name', data: { type: 'string', value: 'changed' } }]
  f.bot._client.write = () => {
    f.emit(f.accepted)
    f.bot._client.emit('set_cursor_item', { contents: Item.toNotch(renamed) })
  }
  await assert.rejects(f.click(f.window, f.source, 0, 0, () => {}), { recoveryRequired: true })
})

for (const event of ['set_player_inventory', 'set_slot']) {
  for (const changed of [false, true]) {
    test(`${event} compares vanilla hotbar indices with the matching menu slot (changed=${changed})`, async () => {
      const f = fixture(true)
      const stone = new Item(registry.itemsByName.stone.id, 1)
      f.window.updateSlot(f.window.inventoryStart + 27, stone)
      f.accepted.items[f.window.inventoryStart + 27] = Item.toNotch(stone)
      f.bot._client.write = () => {
        f.emit(f.accepted)
        const item = changed ? notch(null) : Item.toNotch(stone)
        f.bot._client.emit(event, event === 'set_slot' ? { windowId: -2, slot: 0, item } : { slotId: 0, contents: item })
      }
      const result = f.click(f.window, f.source, 0, 1, () => {}, slots => !slots[f.source])
      if (changed) await assert.rejects(result, { recoveryRequired: true })
      else await result
    })
  }
}

test('delta comparison does not discard components normalized out of warehouse item keys', async () => {
  const f = fixture()
  const hive = new Item(registry.itemsByName.beehive.id, 1)
  f.window.updateSlot(f.source, hive)
  f.accepted.carriedItem = Item.toNotch(hive)
  const changed = new Item(hive.type, 1)
  changed.components = [{ type: 'custom_name', data: { type: 'string', value: 'changed' } }]
  assert.equal(catalog.fromPrismarineItem(hive).itemKey, catalog.fromPrismarineItem(changed).itemKey)
  f.bot._client.write = () => {
    f.emit(f.accepted)
    f.bot._client.emit('set_cursor_item', { contents: Item.toNotch(changed) })
  }
  await assert.rejects(f.click(f.window, f.source, 0, 0, () => {}), { recoveryRequired: true })
})

test('malformed component counts cannot reuse a full confirmation', async () => {
  const f = fixture()
  f.bot._client.write = () => {
    f.emit(f.accepted)
    f.bot._client.emit('set_cursor_item', { contents: { ...f.accepted.carriedItem, addedComponentCount: 1 } })
  }
  await assert.rejects(f.click(f.window, f.source, 0, 0, () => {}), { recoveryRequired: true })
})

test('close accepts identical slot and empty-cursor notifications after its full snapshot', async () => {
  const f = fixture()
  const packet = { windowId: 0, stateId: 2, items: f.window.slots.map(notch), carriedItem: notch(null) }
  f.bot._client.write = () => setImmediate(() => {
    f.emit(packet)
    f.bot._client.emit('set_slot', { windowId: 0, slot: 9, item: packet.items[9] })
    f.bot._client.emit('set_cursor_item', { contents: notch(null) })
  })
  assert.equal(await f.click.close(f.window), true)
})

for (const delta of [
  { windowId: 0, slot: 9, item: { itemCount: 0, unexpected: true } },
  { windowId: 0, slot: 99, item: { itemCount: 0 } },
  { windowId: -1, slot: -1 },
  { windowId: 0, slot: 9, item: Item.toNotch(new Item(registry.itemsByName.stone.id, 2)) }
]) {
  test(`a full confirmation cannot survive a malformed or changed delta ${JSON.stringify(delta)}`, async () => {
    const f = fixture()
    f.bot._client.write = () => { f.emit(f.accepted); f.bot._client.emit('set_slot', delta) }
    await assert.rejects(f.click(f.window, f.source, 0, 0, () => {}), { recoveryRequired: true })
  })
}
