'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Warehouse = require('../src/warehouse')
const ItemCatalog = require('../src/itemCatalog')
const { DEFAULT_CONFIG } = require('../src/config')

function createPlannedHarness ({ barrelSlots, inventorySlots, onClick }) {
  const catalog = new ItemCatalog('1.21.11')
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 20
  config.server.botName = 'xmcbot01'
  config.server.username = 'xmcbot01'

  const slots = new Array(63).fill(null)
  for (const [slot, item] of Object.entries(barrelSlots)) slots[Number(slot)] = item
  for (const [slot, item] of Object.entries(inventorySlots)) slots[Number(slot)] = item

  const container = {
    id: 1,
    inventoryStart: 27,
    inventoryEnd: 63,
    slots,
    selectedItem: null
  }
  const clicks = []
  const bot = {
    username: 'xmcbot01',
    currentWindow: container,
    inventory: {
      inventoryStart: 9,
      items: () => container.slots.slice(27, 63).filter(Boolean)
    },
    clickWindow: async (slot, button, mode) => {
      clicks.push({ slot, button, mode })
      if (onClick) {
        await onClick(container, slot, button, mode)
        return
      }
      if (!container.selectedItem) {
        container.selectedItem = container.slots[slot]
        container.slots[slot] = null
      } else if (!container.slots[slot]) {
        container.slots[slot] = container.selectedItem
        container.selectedItem = null
      } else {
        throw new Error(`unexpected click on non-empty slot ${slot}`)
      }
    }
  }
  const warehouseState = {
    barrelLeases: new Map(),
    barrelSlotLeases: new Map([['-23053,-55,-24781', new Map([['xmcbot01', new Set(Array.from({ length: 27 }, (_, i) => i))]])]])
  }
  const warehouse = new Warehouse(bot, { listChests: () => [], listChestSlots: () => [] }, catalog, config, null, warehouseState)
  return { catalog, container, clicks, warehouse }
}

function makeBeehive (count, beesCount, ticks = 100) {
  return {
    name: 'beehive',
    type: 1126,
    count,
    stackSize: 64,
    metadata: 0,
    nbt: null,
    components: beesCount > 0
      ? [{ type: 'bees', data: { bees: Array.from({ length: beesCount }, () => ({ nbtData: {}, ticksInHive: ticks, minTicksInHive: 2400 })) } }]
      : [],
    removedComponents: []
  }
}

test('tryDepositPlannedInto skips non-stackable beehive slots and places into empty slots', async () => {
  const { container, clicks, warehouse } = createPlannedHarness({
    barrelSlots: {
      5: makeBeehive(1, 3, 120), // 含蜂3（ticks=120）
      7: makeBeehive(10, 0)     // 空蜂箱 x10
    },
    inventorySlots: {
      27: { ...makeBeehive(2, 3, 350), slot: 9, windowSlot: 27 } // 含蜂3（ticks=350）
    }
  })

  const items = warehouse.currentDepositItemsFromContainer(container)
  const result = await warehouse.tryDepositPlannedInto(container, items, '-23053,-55,-24781')

  assert.equal(result.moved, 2)
  assert.equal(clicks.some(c => c.slot === 5 || c.slot === 7), false, '不可合并的含蜂蜂箱绝不能点进 slot 5/7')
  assert.equal(container.slots[0]?.count, 2, '应直接落入第一个空槽 slot 0')
  assert.equal(container.slots[27], null)
})

test('tryDepositPlannedInto does not credit phantom moved items when return-to-source slot update lags behind cursor clear', async () => {
  const sourceItem = { ...makeBeehive(2, 3, 350), slot: 9, windowSlot: 27 }
  const sameStackInBarrel = makeBeehive(1, 3, 350) // 模拟组件恰好相同的部分堆，但服务端拒绝放入并稍后还原
  const { container, warehouse } = createPlannedHarness({
    barrelSlots: {
      5: sameStackInBarrel
    },
    inventorySlots: {
      27: sourceItem
    },
    onClick: async (win, slot) => {
      if (slot === 27 && !win.selectedItem) {
        win.selectedItem = win.slots[27]
        win.slots[27] = null
      } else if (slot === 5 && win.selectedItem) {
        // 模拟服务端拒绝合并：物品仍留在光标上，slot 5 不变
      } else if (slot === 27 && win.selectedItem) {
        // 模拟时序竞态：光标立即清空，但源格 set_slot 延迟 60ms 才到达
        const itemBack = win.selectedItem
        win.selectedItem = null
        setTimeout(() => { win.slots[27] = itemBack }, 60)
      }
    }
  })

  const items = warehouse.currentDepositItemsFromContainer(container)
  const result = await warehouse.tryDepositPlannedInto(container, items, '-23053,-55,-24781')

  assert.equal(result.moved, 0, '目标槽未增加时绝不能虚报 moved')
  assert.equal(container.slots[27]?.count, 2, '等待回包后源格应保持原样 2 个')
})

test('nextDepositChest avoids full barrels with only empty beehives when depositing bee-filled beehives', () => {
  const catalog = new ItemCatalog('1.21.11')
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  const filledHive = makeBeehive(2, 3, 350)
  const hiveKey = catalog.fromPrismarineItem(filledHive).itemKey

  const chestRows = [
    // 桶 A：满 27 格，其中 slot 7 有空蜂箱（同 itemKey），空槽 0
    ...Array.from({ length: 27 }, (_, slot) => ({
      chestId: 'barrel-a',
      x: 0, y: 0, z: 0,
      blockName: 'barrel',
      slot,
      itemKey: slot === 7 ? hiveKey : `minecraft:stone|other-${slot}`,
      amount: slot === 7 ? 10 : 64
    })),
    // 桶 B：有 10 个空槽，无蜂箱
    ...Array.from({ length: 17 }, (_, slot) => ({
      chestId: 'barrel-b',
      x: 5, y: 0, z: 0,
      blockName: 'barrel',
      slot,
      itemKey: `minecraft:stone|other-${slot}`,
      amount: 64
    }))
  ]

  const bot = {
    username: 'xmcbot01',
    entity: { position: { x: 0, y: 0, z: 0 } },
    inventory: { items: () => [filledHive] }
  }
  const warehouse = new Warehouse(bot, { listChestSlots: () => chestRows }, catalog, config, null, {})
  const chosen = warehouse.nextDepositChest()

  assert.equal(chosen?.chestId, 'barrel-b', '含蜂蜂箱应跳过满桶里的空蜂箱假可叠空间，直接选有空槽的桶 B')
})

test('canStackPhysicallyInWindow allows identical plain items and blocks mismatched components', () => {
  const catalog = new ItemCatalog('1.21.11')
  const warehouse = Object.create(Warehouse.prototype)
  warehouse.catalog = catalog

  const plainA = { name: 'stone', type: 1, count: 32, stackSize: 64, components: [], removedComponents: [] }
  const plainB = { name: 'stone', type: 1, count: 16, stackSize: 64, components: [], removedComponents: [] }
  assert.equal(warehouse.canStackPhysicallyInWindow(plainA, plainB), true)

  const emptyHive = makeBeehive(10, 0)
  const filledHiveA = makeBeehive(1, 3, 100)
  const filledHiveB = makeBeehive(1, 3, 200)
  assert.equal(warehouse.canStackPhysicallyInWindow(emptyHive, filledHiveA), false)
  assert.equal(warehouse.canStackPhysicallyInWindow(filledHiveA, filledHiveB), false)
  assert.equal(warehouse.canStackPhysicallyInWindow(emptyHive, makeBeehive(5, 0)), true)
})
