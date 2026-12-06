'use strict'
const { openServerContainer } = require('../craft/server-container-evidence')
const { createConfirmedDepositor } = require('../craft/confirmed-deposit')
const { createConfirmedWindowClicker } = require('../craft/confirmed-window')
const { PackingExecutor } = require('./executor')
const { isEmptySlot } = require('./protocol')

function totals (items) {
  const result = new Map()
  for (const item of items) {
    if (!item?.itemKey || !Number.isSafeInteger(item.amount) || item.amount <= 0) throw new Error('Invalid packing snapshot')
    const amount = (result.get(item.itemKey) || 0) + item.amount
    if (!Number.isSafeInteger(amount)) throw new Error('Packing snapshot overflow')
    result.set(item.itemKey, amount)
  }
  return [...result].sort(([a], [b]) => a.localeCompare(b)).map(([itemKey, amount]) => ({ itemKey, amount }))
}
const same = (a, b) => JSON.stringify(totals(a)) === JSON.stringify(totals(b))
function increase (before, after) {
  const a = new Map(totals(before).map(row => [row.itemKey, row.amount]))
  const b = new Map(totals(after).map(row => [row.itemKey, row.amount]))
  return [...new Set([...a.keys(), ...b.keys()])].flatMap(itemKey => {
    const amount = (b.get(itemKey) || 0) - (a.get(itemKey) || 0)
    if (amount < 0) throw new Error('Unexplained packing barrel delta')
    return amount ? [{ itemKey, amount }] : []
  })
}

// Receipts use named barrels and full authoritative snapshots. Apply ownership
// context only after all source/player or destination/player evidence agrees.
class PackingStorage {
  constructor ({ bot, db, catalog, warehouse, config }) {
    Object.assign(this, { bot, db, catalog, warehouse, config })
    this.decoder = new PackingExecutor({ bot, catalog, warehouse, config })
  }

  clicker () {
    const click = createConfirmedWindowClicker(this.bot, this.catalog, this.config, undefined, { allowContainer: true, allowPacking: true })
    if (!click) throw new Error('Packing requires authoritative container support')
    return click
  }

  inventory () {
    const { bot } = this
    if (bot.currentWindow || bot.inventory.selectedItem || bot.inventory.slots.some((value, slot) => value && (slot < 9 || slot >= 45))) {
      throw new Error('Packing requires empty cursor, grid and equipment and a closed window')
    }
    return totals(bot.inventory.slots.slice(9, 45).filter(Boolean).map(value => this.decoder.normalized(value)))
  }

  async player (check) {
    check()
    if (!await this.clicker().close(this.bot.currentWindow || this.bot.inventory)) throw new Error('Packing player inventory close was not confirmed')
    check()
    return this.inventory()
  }

  chest (chestId) {
    const chest = this.db.listChests().find(row => row.chestId === chestId)
    if (!chest) throw new Error(`Packing named barrel is no longer registered: ${chestId}`)
    return chest
  }

  async open (chest, check) {
    check()
    const Item = require('prismarine-item')(this.bot.registry || this.catalog.mcData)
    let raw
    let openedId = null
    const observeOpen = packet => { openedId = packet.windowId ?? packet.containerId; raw = null }
    const observe = packet => {
      if (openedId !== null && (packet.windowId ?? packet.containerId) === openedId) raw = structuredClone(packet)
    }
    const invalidate = () => { raw = null }
    const observeSlot = packet => {
      if ([openedId, 0, -1, 255, -2, 254].includes(packet.windowId ?? packet.containerId)) invalidate()
    }
    const events = ['window_items', 'container_set_content']
    const opens = ['open_window', 'open_screen']
    const deltas = [
      ['set_slot', observeSlot], ['container_set_slot', observeSlot],
      ['set_cursor_item', invalidate], ['container_set_cursor_item', invalidate], ['set_player_inventory', invalidate]
    ]
    for (const event of opens) this.bot._client.on(event, observeOpen)
    for (const event of events) this.bot._client.on(event, observe)
    for (const [event, listener] of deltas) this.bot._client.on(event, listener)
    let snapshot
    try {
      snapshot = await openServerContainer(this.warehouse, chest, this.catalog, this.bot)
      check()
      const window = snapshot.container
      if (!/^minecraft:generic_9x[1-6]$/.test(window.type) || (raw?.windowId ?? raw?.containerId) !== window.id) throw new Error('Invalid packing barrel menu')
      const decode = value => {
        if (!value || typeof value !== 'object' || (this.bot.registry.supportFeature('itemsWithComponents')
          ? !Number.isSafeInteger(value.itemCount) || value.itemCount < 0 || (value.itemCount === 0 && !isEmptySlot(value))
          : typeof value.present !== 'boolean')) throw new Error('Invalid packing raw server slot')
        const item = Item.fromNotch(value)
        if (item) this.decoder.normalized(item)
        return item
      }
      const slots = raw.items ?? raw.slots
      if (!Array.isArray(slots) || slots.length !== window.inventoryEnd || !Object.hasOwn(raw, 'carriedItem') || decode(raw.carriedItem)) throw new Error('Invalid packing server cursor or slots')
      const decoded = slots.map(decode)
      decoded.forEach((value, slot) => window.updateSlot(slot, value))
      window.selectedItem = null
      // The helper's await handoff can receive another full packet. Derive both
      // records and local slots from the same latest, strictly decoded packet.
      const chestSlots = decoded.slice(0, window.inventoryStart).flatMap((value, slot) => value ? [{ ...this.decoder.normalized(value), slot }] : [])
      const playerItems = totals(decoded.slice(window.inventoryStart).filter(Boolean).map(value => this.decoder.normalized(value)))
      return { container: window, chestSlots, playerItems }
    } catch (error) {
      if (snapshot) await this.clicker().close(snapshot.container)
      throw error
    } finally {
      for (const event of events) this.bot._client.removeListener(event, observe)
      for (const event of opens) this.bot._client.removeListener(event, observeOpen)
      for (const [event, listener] of deltas) this.bot._client.removeListener(event, listener)
    }
  }

  async close (snapshot, check) {
    if (!await this.clicker().close(snapshot.container)) throw new Error('Packing barrel close was not confirmed')
    check()
    const player = this.inventory()
    if (!same(player, snapshot.playerItems)) throw new Error('Packing player changed on barrel close')
    return player
  }

  async read (chestId, check, refresh = true, context = {}) {
    return this.warehouse.withBarrelLeases([chestId], async () => {
      const snapshot = await this.open(this.chest(chestId), check)
      await this.close(snapshot, check)
      const result = { chestId, items: totals(snapshot.chestSlots), slots: snapshot.chestSlots, player: snapshot.playerItems }
      if (refresh) this.applySnapshots([result], context)
      return result
    })
  }

  // 批次计划只提供待复核的物品种类，已确认取出的数量来自各桶的槽位回执。
  batchTakeKeys (operation) {
    const batch = operation.plan?.boxes?.[operation.data.batchIndex]
    if (!batch) return []
    return [...new Set([...(batch.inputs || []), batch.box].map(row => row.itemKey).filter(Boolean))]
  }

  returnContext (operation) {
    return { cause: 'packing', owner: operation.owner.uuid }
  }

  applySnapshots (snapshots, context) {
    this.db.transaction(() => {
      const pending = this.db.listSlotLedgerPending?.() || []
      for (const snapshot of snapshots) {
        if (pending.some(row => row.chestId === snapshot.chestId && row.botId !== this.warehouse.botId)) {
          throw new Error(`木桶 ${snapshot.chestId} 还有其他机器人的搬运记录待复核。`)
        }
        const previous = pending.find(row => row.chestId === snapshot.chestId)
        const evidence = previous ? this.db.mergeSlotLedgerContexts([previous.context, context]) : context
        this.db.replaceChestSlots(snapshot.chestId, snapshot.slots, evidence)
        this.db.clearSlotLedgerPending?.(snapshot.chestId, this.warehouse.botId)
      }
    })
  }

  async withdrawal (operation, check) {
    const baselines = operation.data.withdrawalIntent.chests
    return this.warehouse.withBarrelLeases(baselines.map(row => row.chestId), async () => {
      const chests = []
      const snapshots = []
      let player = null
      const withdrawn = []
      for (const baseline of baselines) {
        const current = await this.read(baseline.chestId, check, false)
        if (player && !same(player, current.player)) throw new Error('Packing player changed while proving withdrawal')
        player = current.player
        withdrawn.push(...increase(current.items, baseline.before))
        chests.push({ chestId: baseline.chestId, after: current.items })
        snapshots.push(current)
      }
      if (!same(withdrawn, player || [])) throw new Error('Packing withdrawal source/player conservation failed')
      const batch = operation.plan.boxes[operation.data.batchIndex]
      const planned = new Map(totals([...batch.inputs, batch.box]).map(row => [row.itemKey, row.amount]))
      if (totals(withdrawn).some(row => row.amount > (planned.get(row.itemKey) || 0))) throw new Error('Packing withdrawal exceeds planned batch')
      check()
      this.applySnapshots(snapshots, { cause: 'packing', takeKeys: this.batchTakeKeys(operation) })
      return { chests, withdrawn: totals(withdrawn), inventoryAfter: player || [] }
    })
  }

  async observeReturn (operation, check) {
    const baselines = operation.data.returnIntent.chests
    return this.warehouse.withBarrelLeases(baselines.map(row => row.chestId), async () => {
      const chests = []
      const snapshots = []
      const gains = []
      let player = null
      for (const baseline of baselines) {
        const current = await this.read(baseline.chestId, check, false)
        if (player && !same(player, current.player)) throw new Error('Packing player changed while proving return')
        player = current.player
        gains.push(...increase(baseline.before, current.items))
        chests.push({ chestId: baseline.chestId, after: current.items })
        snapshots.push(current)
      }
      if (player === null) player = await this.player(check)
      if (!same([...gains, ...player], operation.data.returnIntent.returned)) throw new Error('Packing named barrels and player do not conserve the return')
      check()
      this.applySnapshots(snapshots, this.returnContext(operation))
      return { chests, player }
    })
  }

  async returnBaseline (chestId, player, check) {
    const snapshot = await this.read(chestId, check, false)
    if (!same(snapshot.player, player)) throw new Error('Packing return player changed between destinations')
    const recorded = this.db.listChestSlots().filter(row => row.chestId === chestId && Number.isInteger(row.slot))
    if (!this.warehouse.sameCraftChestSlots(snapshot.slots, recorded)) throw new Error('Packing destination snapshot differs from registered slots')
    return { chestId, before: snapshot.items }
  }

  async store (operation, ledger, check) {
    const ownerFor = () => operation.owner.uuid
    // Initial intent must include a baseline before the first physical click.
    if (!operation.data.returnIntent) {
      const returned = totals(operation.data.held)
      const chests = []
      if (returned.length) {
        const chest = this.warehouse.nextDepositChest(new Set(), { ownerFor })
        if (!chest) throw new Error('Packing has no safe registered destination barrel')
        chests.push(await this.returnBaseline(chest.chestId, returned, check))
      }
      operation = ledger.checkpoint(operation.id, 'returning', { ...operation.data, returnIntent: { chests, returned } })
    }
    let observed = await this.observeReturn(operation, check)
    const attempted = new Set()
    // Finite local candidates; no discovery or repeated no-progress barrels.
    for (let attempt = 0; observed.player.length && attempt < 11; attempt++) {
      check()
      let chestId = operation.data.returnIntent.chests.find(row => !attempted.has(row.chestId))?.chestId
      if (!chestId) {
        const chest = this.warehouse.nextDepositChest(attempted, { ownerFor })
        if (!chest) break
        chestId = chest.chestId
        const baseline = await this.returnBaseline(chestId, observed.player, check)
        operation = ledger.checkpoint(operation.id, 'returning', { ...operation.data, returnIntent: {
          ...operation.data.returnIntent, chests: [...operation.data.returnIntent.chests, baseline]
        } })
      }
      attempted.add(chestId)
      const destinations = operation.data.returnIntent.chests.map(row => row.chestId)
      observed = await this.warehouse.withBarrelLeases(destinations, async () => {
        const snapshot = await this.open(this.chest(chestId), check)
        try {
          const prior = observed.chests.find(row => row.chestId === chestId)?.after || operation.data.returnIntent.chests.find(row => row.chestId === chestId).before
          if (!same(snapshot.chestSlots, prior) || !same(snapshot.playerItems, observed.player)) throw new Error('Packing destination/player changed before return')
          const deposit = createConfirmedDepositor(this.warehouse, check, snapshot.container, undefined, { chestId, ownerFor })
          if (!deposit) throw new Error('Packing authoritative deposit adapter unavailable')
          this.warehouse.markSlotLedgerPending?.(chestId, this.returnContext(operation))
          const window = snapshot.container
          for (let slot = window.inventoryStart; slot < window.inventoryEnd; slot++) {
            check()
            const value = window.slots[slot]
            if (!value) continue
            value.windowSlot = slot
            await deposit(window, value)
            check()
          }
          snapshot.playerItems = totals(window.slots.slice(window.inventoryStart).filter(Boolean).map(value => this.decoder.normalized(value)))
          await this.close(snapshot, check)
        } catch (error) {
          if (this.bot.currentWindow) await this.clicker().close(snapshot.container)
          throw error
        } finally {
          // A sync may have read this barrel during an awaited transfer. Mark
          // even uncertain returns before releasing the warehouse lock.
          this.warehouse.noteChestMutation(chestId)
        }
        return this.observeReturn(operation, check)
      })
    }
    if (observed.player.length) throw new Error('Packing return has insufficient registered storage capacity')
    check()
    return ledger.checkpoint(operation.id, 'stored', { ...operation.data, held: [], storedProof: { chests: observed.chests, inventoryAfter: [] } })
  }
}
module.exports = { PackingStorage, totals, same, increase }
