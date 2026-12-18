'use strict'

const { isDeepStrictEqual } = require('node:util')
const { AsyncResource } = require('node:async_hooks')
const { serialize, deserialize } = require('node:v8')
const { shortKey } = require('../traceLog')
const { isEmptySlot } = require('../packing/protocol')
const { canStackPhysically } = require('../utils')
const { repeatsPlayerState } = require('./server-container-evidence')

// Modern menu clicks do not acknowledge correctly predicted
// input/cursor changes. A mismatched stateId still applies the click, then makes
// Vanilla/Paper send the complete authoritative menu, including carriedItem.
// Send no speculative changedSlots (1.21.11 uses hashed slots on this packet).
function createConfirmedWindowClicker (bot, catalog, config, emitDebug = () => {}, options = {}) {
  if (!bot.supportFeature?.('stateIdUsed') || typeof bot._client?.write !== 'function') return null
  const registry = bot.registry || catalog.mcData
  const Item = require('prismarine-item')(registry)
  const emptyClickCursor = registry.version['>=']('1.21.5') ? null : Item.toNotch(null)
  const modernSlots = registry.supportFeature('itemsWithComponents')
  const copy = (value, count = value?.count) => {
    if (!value || !count) return null
    const result = new Item(value.type, count, value.metadata, value.nbt)
    if (value.components) result.components = structuredClone(value.components)
    if (value.removedComponents) result.removedComponents = structuredClone(value.removedComponents)
    return result
  }
  const equal = (a, b) => !a || !b
    ? !a && !b
    : a.count === b.count && catalog.fromPrismarineItem(a).itemKey === catalog.fromPrismarineItem(b).itemKey
  const sameItem = (a, b) => Boolean(
    a && b &&
    catalog.fromPrismarineItem(a).itemKey === catalog.fromPrismarineItem(b).itemKey &&
    canStackPhysically(a, b, catalog)
  )
  const boxShell = value => {
    if (!value || value.count !== 1 || !value.name?.endsWith('shulker_box')) return null
    const shell = copy(value)
    const containerType = type => type === 'container' || type === 'minecraft:container'
    shell.components = (shell.components || []).filter(component => !containerType(component.type))
    shell.removedComponents = (shell.removedComponents || []).filter(component => !containerType(component.type || component))
    return { type: shell.type, metadata: shell.metadata, nbt: shell.nbt,
      components: shell.components, removedComponents: shell.removedComponents }
  }
  const contextLabel = options.contextLabel || 'craft'
  const contextName = {
    barrel_withdraw: '木桶取货', barrel_deposit: '木桶存入', shulker_take: '取源潜影盒', quick_shulker: '潜影盒取货'
  }[contextLabel]
  const failure = (message, detail) => Object.assign(new Error(contextName ? `${contextName}：${detail}` : message),
    { playerMessage: detail, originalMessage: message },
    options.markRecoveryRequired === false ? { uncertainTransfer: true } : { recoveryRequired: true })
  const debug = (event, details) => {
    try { emitDebug(event, typeof details === 'function' ? details() : details) } catch { /* Logging cannot affect window confirmation. */ }
  }
  const summarize = item => {
    if (!item) return null
    const value = catalog.fromPrismarineItem(item)
    return { itemId: value.itemId, amount: item.count, fingerprint: shortKey(value.itemKey) }
  }
  // Packing cannot interpret malformed protocol slots as empty. Keep this
  // stricter decode opt-in so ordinary crafting callers retain their contract.
  const decode = raw => {
    if (options.allowPacking && (!raw || typeof raw !== 'object' ||
      (registry.supportFeature('itemsWithComponents')
        ? !Number.isSafeInteger(raw.itemCount) || raw.itemCount < 0 || (raw.itemCount === 0 && !isEmptySlot(raw))
        : typeof raw.present !== 'boolean'))) throw failure('invalid packing protocol slot', '服务端槽位数据无效。')
    const value = Item.fromNotch(raw)
    if (options.allowPacking && value && (!registry.items[value.type] || !Number.isSafeInteger(value.count) || value.count <= 0)) {
      throw failure('invalid packing item', '服务端物品数据无效。')
    }
    return value
  }
  const windowId = packet => packet.windowId ?? packet.containerId
  const emptySlot = () => modernSlots ? { itemCount: 0 } : { present: false }
  const validRawSlot = raw => !!raw && typeof raw === 'object' && !Array.isArray(raw) &&
    (modernSlots
      ? Number.isSafeInteger(raw.itemCount) && raw.itemCount >= 0 && (raw.itemCount !== 0 || isEmptySlot(raw))
      : typeof raw.present === 'boolean')
  const emptyOffhandSlot = raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
    if (isEmptySlot(raw)) return true
    if (!modernSlots) return raw.present === false && Object.keys(raw).length === 1
    return raw.itemCount === 0 &&
      Object.keys(raw).every(key => ['itemCount', 'components', 'removeComponents'].includes(key)) &&
      (raw.components === undefined || (Array.isArray(raw.components) && raw.components.length === 0)) &&
      (raw.removeComponents === undefined || (Array.isArray(raw.removeComponents) && raw.removeComponents.length === 0))
  }
  // Vanilla container menus omit the offhand from their own slot array and
  // notify it through window 0 separately. Retain its pre-click protocol value.
  const captureOffhand = () => {
    const slots = bot.inventory?.slots
    if (!Array.isArray(slots) || slots.length <= 45) return { known: false, raw: null, mismatch: false }
    return { known: true, raw: slots[45] ? Item.toNotch(slots[45]) : emptySlot(), mismatch: false }
  }
  const matchesOffhand = (offhand, raw) => offhand.known &&
    (emptyOffhandSlot(raw) ? emptyOffhandSlot(offhand.raw) :
      validRawSlot(raw) && isDeepStrictEqual(raw, offhand.raw))
  const incrementalListeners = (window, snapshot, invalidate, ignoredWindowSlots = new Set(), offhand = null, toleratedSlot = null) => {
    // A repeated value does not supersede a complete server snapshot. Changed,
    // malformed or unrepresented values still require a fresh full response.
    const compare = (raw, select, context) => {
      const current = snapshot()
      if (!current) return
      try {
        if (!validRawSlot(raw)) throw new Error('invalid slot')
        const expected = select(current)
        if (expected === undefined) {
          invalidate('unrepresented_delta', context)
        } else if (!isDeepStrictEqual(raw, expected)) {
          invalidate('delta_mismatch', {
            ...context,
            expected: summarize(decode(expected)),
            observed: summarize(decode(raw))
          })
        }
      } catch (error) {
        invalidate('invalid_delta', { ...context, detail: error.message })
      }
    }
    const playerSlot = slot => window === bot.inventory ? slot
      : Number.isInteger(slot) && slot >= 9 && slot < 45 ? window.inventoryStart + slot - 9 : -1
    // Direct inventory packets use vanilla Inventory indices, unlike menu slots.
    const inventorySlot = slot => !Number.isInteger(slot) || slot < 0 || slot > 40 ? -1
      : slot < 9 ? slot + 36 : slot < 36 ? slot : slot < 40 ? 44 - slot : 45
    const compareOffhand = (raw, context) => {
      if (!offhand) return false
      if (!matchesOffhand(offhand, raw)) {
        offhand.mismatch = true
        const reason = !offhand.known
          ? 'offhand_baseline_unavailable'
          : validRawSlot(raw) ? 'offhand_mismatch' : 'invalid_offhand_delta'
        invalidate(reason, context)
      }
      return true
    }
    const compareSlot = (raw, slot, context) => compare(raw, current =>
      Number.isInteger(slot) && slot >= 0 && slot < current.rawSlots.length ? current.rawSlots[slot] : undefined, context)
    const onSlot = (packet, event) => {
      const id = windowId(packet)
      const context = { event, windowId: id, slot: packet.slot }
      if (offhand && ((id === 0 && packet.slot === 45) ||
          ((id === -2 || id === 254) && inventorySlot(packet.slot) === 45))) {
        compareOffhand(packet.item, context)
        return
      }
      if (id === -1 || id === 255) {
        if (packet.slot !== -1) invalidate('legacy_cursor_slot', { event, windowId: id, slot: packet.slot })
        else compare(packet.item, current => current.rawCarried, { event, windowId: id, slot: -1 })
      } else if (id === window.id) {
        // 他 bot 任务占用内的增量来自他 bot 正在进行的取货：直接忽略，不参与本 bot 确认。
        if (!ignoredWindowSlots.has(packet.slot) && !(toleratedSlot && toleratedSlot(packet.slot))) {
          compareSlot(packet.item, packet.slot, { event, windowId: id, slot: packet.slot })
        }
      } else if (id === 0) {
        compareSlot(packet.item, playerSlot(packet.slot), { event, windowId: id, slot: packet.slot })
      } else if (id === -2 || id === 254) {
        compareSlot(packet.item, playerSlot(inventorySlot(packet.slot)), { event, windowId: id, slot: packet.slot })
      }
    }
    const onCursor = (packet, event) => compare(packet.contents, current => current.rawCarried, { event })
    return [
      ['set_slot', packet => onSlot(packet, 'set_slot')],
      ['container_set_slot', packet => onSlot(packet, 'container_set_slot')],
      ['set_cursor_item', packet => onCursor(packet, 'set_cursor_item')],
      ['container_set_cursor_item', packet => onCursor(packet, 'container_set_cursor_item')],
      ['set_player_inventory', packet => {
        const slot = inventorySlot(packet.slotId)
        const context = { event: 'set_player_inventory', windowId: 0, slot: packet.slotId }
        if (offhand && slot === 45) compareOffhand(packet.contents, context)
        else compareSlot(packet.contents, playerSlot(slot), context)
      }]
    ]
  }

  let quickSourceShell = null
  const click = async function (window, slot, mouseButton, mode, check, accept, requireStableRead = false) {
    check()
    const reading = slot === -1 && mode === 0 && typeof accept === 'function'
    const stableRead = reading && requireStableRead
    const quickSourceSlot = options.quickSourceSlot
    // 他 bot 任务占用放行：返回 true 的窗口槽位（window.slots 下标）跳过严格比对，
    // 视为他 bot 正在搬运的临时变化。光标与副手校验不经过这里，始终严格。
    const toleratedSlot = typeof options.toleratedSlot === 'function' ? options.toleratedSlot : null
    const quickBox = quickSourceSlot !== undefined
    if (quickBox && (!Number.isInteger(quickSourceSlot) || quickSourceSlot < window.inventoryStart ||
      quickSourceSlot >= window.inventoryEnd || !boxShell(window.slots[quickSourceSlot]) || slot === quickSourceSlot)) {
      throw failure('quick-box source slot changed or was selected for transfer', '源盒槽位已改变。')
    }
    if (quickBox) {
      const shell = boxShell(window.slots[quickSourceSlot])
      if (quickSourceShell && !isDeepStrictEqual(quickSourceShell, shell)) throw failure('quick-box source identity changed between clicks', '连续点击之间的源盒身份已改变。')
      quickSourceShell ||= deserialize(serialize(shell))
    }
    const allowedContainer = options.allowContainer &&
      (window.type?.match(/^minecraft:generic_9x[1-6]$/) || (quickBox && window.type === 'minecraft:shulker_box')) &&
      window.inventoryEnd - window.inventoryStart === 36 && window.slots.length === window.inventoryEnd
    const stone = options.allowStonecutter && window.type === 'minecraft:stonecutter' &&
      window.inventoryStart === 2 && window.inventoryEnd === 38 && window.slots.length === 38
    const allowed = stone || window.type?.match(/^minecraft:(inventory|crafting)$/) ||
      (allowedContainer && (mode === 1 || (mode === 0 && [0, 1].includes(mouseButton)))) ||
      (options.allowPacking && window.type === 'minecraft:shulker_box' && mode === 1 &&
        window.inventoryStart === 27 && window.inventoryEnd === 63 && window.slots.length === 63)
    if (![bot.inventory, bot.currentWindow].includes(window) || !allowed) {
      throw failure('confirmed craft click lost its inventory window', '操作前窗口已改变。')
    }
    const expected = window.slots.map(value => copy(value))
    // The plugin rewrites only this source box's container component while
    // moving its contents. Its shell/owner identity and every other slot and
    // cursor remain strict. Final box NBT and ledger settlement are separate.
    const slotEqual = (before, after, index) => quickBox && index === quickSourceSlot
      ? boxShell(before) !== null && isDeepStrictEqual(boxShell(before), boxShell(after))
      : equal(before, after)
    let cursor = copy(window.selectedItem)
    const value = expected[slot]
    if (mode === 0 && !reading) {
      if (mouseButton === 0) {
        if (sameItem(cursor, value)) {
          const moved = Math.min(value.stackSize - value.count, cursor.count)
          expected[slot] = copy(value, value.count + moved)
          cursor = copy(cursor, cursor.count - moved)
        } else {
          expected[slot] = cursor
          cursor = value
        }
      } else if (!cursor) {
        cursor = copy(value, Math.ceil((value?.count || 0) / 2))
        expected[slot] = copy(value, Math.floor((value?.count || 0) / 2))
      } else if (!value || sameItem(cursor, value)) {
        const moved = !value || value.count < value.stackSize ? 1 : 0
        expected[slot] = copy(cursor, (value?.count || 0) + moved)
        cursor = copy(cursor, cursor.count - moved)
      } else {
        expected[slot] = cursor
        cursor = value
      }
    } else if (!reading && (mode !== 1 || !accept)) {
      throw failure('confirmed craft shift-click requires an expected server state', '整组转移缺少服务端结果校验。')
    }
    const timeoutMs = Math.max(1, Number(config?.craft?.confirmTimeoutMs) || 5000)
    const ignoredRecipePreview = mode === 0 && slot !== 0 &&
      window.type?.match(/^minecraft:(inventory|crafting)$/)
    const previewSlot = ignoredRecipePreview ? 0 : stone && mode === 0 ? 1 : -2
    debug('executor.window_confirmation_start', { contextLabel, windowId: window.id, slot, mouseButton, mode, timeoutMs, sentAt: Date.now() })
    const startedAt = performance.now()
    let responseCount = 0
    let incompleteResponseCount = 0
    let rejectedResponseCount = 0
    let firstResponseMs = null
    let lastResponseMs = null
    let lastResponseStateId = null
    let closedByServer = false
    let confirmationMs = null
    let lastRejected = null
    let invalidationCount = 0
    let lastInvalidation = null
    let resyncRequestCount = 0
    let resyncRequestedMs = null
    let resyncError = null
    const offhand = window === bot.inventory ? null : captureOffhand()
    const diagnostics = () => {
      let lastMismatch = null
      if (lastRejected) {
        if (mode === 1) lastMismatch = {
          reason: 'shift_state', stateId: lastRejected.stateId, sourceEmpty: !lastRejected.slots[slot],
          carried: summarize(lastRejected.carried),
          playerChanges: lastRejected.slots.slice(window.inventoryStart, window.inventoryEnd)
            .flatMap((item, index) => {
              const windowSlot = window.inventoryStart + index
              return equal(item, expected[windowSlot]) ? [] : [{
                slot: windowSlot, expected: summarize(expected[windowSlot]), observed: summarize(item)
              }]
            })
        }
        else if (!equal(cursor, lastRejected.carried)) {
          lastMismatch = { reason: 'cursor', expected: summarize(cursor), observed: summarize(lastRejected.carried) }
        } else {
          const index = expected.findIndex((value, index) => index !== 0 &&
            !(toleratedSlot && toleratedSlot(index)) && !slotEqual(value, lastRejected.slots[index], index))
          if (index >= 0) lastMismatch = { reason: 'slot', slot: index, expected: summarize(expected[index]), observed: summarize(lastRejected.slots[index]) }
        }
      }
      return { contextLabel, windowId: window.id, slot, mouseButton, mode, timeoutMs,
        elapsedMs: performance.now() - startedAt, firstResponseMs, lastResponseMs,
        lastResponseStateId, closedByServer, confirmationMs,
        responseCount, incompleteResponseCount, rejectedResponseCount, lastMismatch,
        invalidationCount, lastInvalidation, resyncRequestCount, resyncRequestedMs,
        offhandBaselineAvailable: !!offhand?.known, offhandMismatch: !!offhand?.mismatch }
    }
    let confirmed = null
    const ready = () => confirmed && (!stableRead || confirmed.repeated)
    let decodeError = null
    let wakeConfirmation = null
    const wake = () => {
      if (!wakeConfirmation) return
      const resolve = wakeConfirmation
      wakeConfirmation = null
      resolve()
    }
    const requestSnapshot = () => {
      if (resyncRequestCount || closedByServer || (bot.currentWindow || bot.inventory) !== window) return
      resyncRequestCount++
      resyncRequestedMs = performance.now() - startedAt
      try {
        bot._client.write('window_click', { windowId: window.id, stateId: -1, slot: -1, mouseButton: 0, mode: 0,
          changedSlots: [], cursorItem: emptyClickCursor })
      } catch (error) {
        resyncError = error
        wake()
      }
    }
    const invalidate = (reason = 'unknown', details = {}) => {
      if (!confirmed) return
      invalidationCount++
      lastInvalidation = { reason, confirmationMs, ...details }
      debug('executor.window_confirmation_invalidated', lastInvalidation)
      confirmed = null
      if (options.resyncInvalidatedConfirmation) requestSnapshot()
    }
    const onContent = packet => {
      if (windowId(packet) !== window.id) {
        const raw = packet.items ?? packet.slots
        if (offhand && windowId(packet) === 0 && Array.isArray(raw) && raw.length > 45 &&
            !matchesOffhand(offhand, raw[45])) offhand.mismatch = true
        if (windowId(packet) === 0 && confirmed && (options.allowPacking || bot.currentWindow !== window ||
            !registry.supportFeature('itemsWithComponents') ||
            !repeatsPlayerState(packet, confirmed.rawSlots, confirmed.rawCarried, window,
              offhand?.known ? offhand.raw : null))) {
          invalidate('player_refresh_mismatch', { windowId: 0, stateId: packet.stateId })
        }
        return
      }
      // Only the latest relevant response may authorize mirroring state. A
      // later rejected/incomplete response must not leave an old acceptance.
      const previous = confirmed
      if (stableRead) confirmed = null
      else invalidate('full_content_superseded', { windowId: window.id, stateId: packet.stateId })
      decodeError = null
      responseCount++
      lastResponseMs = performance.now() - startedAt
      firstResponseMs ??= lastResponseMs
      lastResponseStateId = packet.stateId
      const raw = packet.items ?? packet.slots
      if (!Array.isArray(raw) || raw.length !== window.slots.length || !Object.hasOwn(packet, 'carriedItem')) {
        incompleteResponseCount++
        return
      }
      try {
        const slots = raw.map(decode)
        const carried = decode(packet.carriedItem)
        const matches = reading || mode === 1
          ? accept(slots, carried)
          : equal(cursor, carried) && expected.every((value, index) =>
            index === previewSlot || (toleratedSlot && toleratedSlot(index)) ||
            slotEqual(value, slots[index], index))
        if (matches && (!offhand || !offhand.mismatch)) {
          confirmed = { slots, carried, stateId: packet.stateId,
            rawSlots: deserialize(serialize(raw)), rawCarried: deserialize(serialize(packet.carriedItem)) }
          // Earlier predicted pickup/place clicks can each produce a full
          // menu, even across socket turns. Only consecutive matching reads
          // establish the settled state, including any server correction.
          if (stableRead) {
            confirmed.repeated = !!previous && isDeepStrictEqual(previous.rawCarried, packet.carriedItem) &&
              raw.every((value, index) => toleratedSlot?.(index) || isDeepStrictEqual(value, previous.rawSlots[index]))
          }
          confirmationMs ??= performance.now() - startedAt
          invalidationCount = 0
          lastInvalidation = null
        } else {
          rejectedResponseCount++
          lastRejected = { slots, carried, stateId: packet.stateId }
        }
      } catch (cause) { decodeError = cause }
      if (confirmed || decodeError) wake()
    }
    const listeners = [
      ['window_items', onContent], ['container_set_content', onContent],
      ['close_window', packet => {
        if (windowId(packet) !== window.id) return
        closedByServer = true
        wake()
      }],
      // Placement clicks can change only the server-derived recipe preview in
      // slot 0. The result slot remains strict for every other click and is
      // validated separately after the whole wave is staged.
      ...incrementalListeners(window, () => confirmed, invalidate,
        previewSlot >= 0 ? new Set([previewSlot]) : new Set(), offhand, toleratedSlot)
    // Socket events arrive outside the order's async task. Lease checks must
    // retain the task that sent this click, including for incremental replies.
    ].map(([name, listener]) => [name, AsyncResource.bind(listener)])
    for (const [name, listener] of listeners) bot._client.on(name, listener)
    const expires = Date.now() + timeoutMs
    // A transfer can receive no full reply. Ask for content once within
    // the original deadline, never replay the transfer or accept a prediction.
    const silentRead = (options.resyncSilentSplit && mode === 0) || (options.resyncSilentShift && mode === 1)
    const probeAt = silentRead && allowedContainer && slot >= 0
      ? Date.now() + Math.min(1000, Math.ceil(timeoutMs / 2)) : Infinity
    try {
      bot._client.write('window_click', { windowId: window.id, stateId: -1, slot, mouseButton, mode,
        changedSlots: [], cursorItem: emptyClickCursor })
      while (!ready()) {
        // Packing cancellation stops the next transfer, but first drains this
        // sent click through its response/timeout before a recovery close.
        if (!options.allowPacking) check()
        if (resyncError) throw failure(`cannot request a fresh craft window snapshot: ${resyncError.message}`, '无法请求新的服务端窗口快照。')
        if (decodeError) throw failure(`cannot decode confirmed craft window: ${decodeError.message}`, '无法读取服务端窗口快照；服务端返回的数据格式不完整。')
        if (contextName && closedByServer) throw failure('craft window closed before server confirmation', '服务端在确认转移前关闭了窗口。')
        if (Date.now() >= expires) {
          debug('executor.window_confirmation_timeout', diagnostics)
          throw failure('server did not confirm the craft window click and cursor', '服务端未确认槽位变化和光标状态。')
        }
        if (stableRead && confirmed && !resyncRequestCount && bot.currentWindow === window) {
          requestSnapshot()
          continue
        }
        if (!resyncRequestCount && responseCount === 0 && Date.now() >= probeAt &&
            !closedByServer && bot.currentWindow === window) {
          requestSnapshot()
          debug('executor.window_split_snapshot_requested', diagnostics)
          continue
        }
        await new Promise(resolve => {
          const timer = setTimeout(() => {
            wakeConfirmation = null
            resolve()
          }, Math.min(5, Math.max(1, expires - Date.now())))
          wakeConfirmation = () => {
            clearTimeout(timer)
            wakeConfirmation = null
            resolve()
          }
          if (ready() || decodeError) wake()
        })
      }
      check()
      if ((bot.currentWindow || bot.inventory) !== window &&
        !(options.allowContainer && !bot.currentWindow && confirmed)) {
        throw failure('craft window closed before server confirmation', '确认结束前窗口已改变。')
      }
      // Mineflayer's content listener updates slots, but not carriedItem. Also
      // mirror the table's 36 player slots so final verification sees real data.
      confirmed.slots.forEach((value, index) => window.updateSlot(index, copy(value)))
      window.selectedItem = copy(confirmed.carried)
      if (window !== bot.inventory) {
        for (let index = 0; index < 36; index++) bot.inventory.updateSlot(9 + index, copy(confirmed.slots[window.inventoryStart + index]))
      }
      debug('executor.window_click_confirmed', () => ({ ...diagnostics(), stateId: confirmed.stateId }))
      return { slots: confirmed.slots, carried: confirmed.carried, stateId: confirmed.stateId }
    } catch (cause) {
      let details
      try { details = diagnostics() } catch { details = { contextLabel, windowId: window.id, slot, mode } }
      debug('executor.window_confirmation_failure', { ...details, message: cause?.message || String(cause) })
      if (options.markRecoveryRequired === false && cause instanceof Error) {
        cause.uncertainTransfer = true
        cause.windowConfirmation = details
      }
      throw cause
    } finally {
      for (const [name, listener] of listeners) bot._client.removeListener(name, listener)
    }
  }

  // Close does not guarantee a content/cursor packet. A PICKUP at slot -1 is a
  // valid no-op, even with a carried item (-999 is the drop slot). Request a
  // full player menu after close so recovery never parks a stale local cursor.
  // The reread also reports whether the server answered: a caller that moves
  // cursor or crafting-slot items must not act on a menu the server never sent.
  // Closing the player's own menu makes the server return grid and cursor items
  // to the backpack and drop what does not fit. A caller that decides what to
  // move from the answer therefore reads it with closeMenu: false.
  const rereadPlayerMenu = (window, { answerWhenResponded = false, closeMenu = true } = {}) => new Promise(resolve => {
    const startedAt = performance.now()
    let responseCount = 0
    let finished = false
    let confirmed = false
    let responded = false
    let snapshot = null
    let timer
    let answerTimer
    const offhand = window === bot.inventory ? null : captureOffhand()
    const closed = closeMenu || window !== bot.inventory
    const invalidate = () => { confirmed = false; snapshot = null }
    const finish = accepted => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      clearTimeout(answerTimer)
      if (accepted) bot.playerMenuNeedsReread = false
      for (const [name, listener] of listeners) bot._client.removeListener(name, listener)
      debug('executor.window_close_confirmed', { contextLabel, windowId: window.id, closed, responded, confirmed: accepted, elapsedMs: performance.now() - startedAt, responseCount })
      resolve({ responded, clean: accepted })
    }
    const content = packet => {
      if (windowId(packet) !== 0) return
      invalidate()
      responseCount++
      const slots = packet.items ?? packet.slots
      if (!Array.isArray(slots) || slots.length !== bot.inventory.slots.length || !Object.hasOwn(packet, 'carriedItem')) return
      if (offhand && slots.length > 45 && !matchesOffhand(offhand, slots[45])) offhand.mismatch = true
      try {
        const decoded = slots.map(decode)
        const carried = decode(packet.carriedItem)
        decoded.forEach((value, slot) => bot.inventory.updateSlot(slot, copy(value)))
        window.selectedItem = copy(carried)
        bot.inventory.selectedItem = copy(carried)
        responded = true
        confirmed = (!offhand || !offhand.mismatch) && !carried && !decoded.slice(0, 5).some(Boolean)
        if (confirmed) snapshot = { rawSlots: deserialize(serialize(slots)), rawCarried: deserialize(serialize(packet.carriedItem)) }
        // Keep observing the rest of this response burst before resolving. A
        // caller that acts on the residue does not wait out the clean timeout.
        if (confirmed) queueMicrotask(() => { if (confirmed) finish(true) })
        else if (answerWhenResponded && !answerTimer) {
          answerTimer = setTimeout(() => { if (responded) finish(false) }, 0)
        }
      } catch { /* Recovery must reread an undecodable window. */ }
    }
    const listeners = [
      ['window_items', content], ['container_set_content', content],
      ...incrementalListeners(bot.inventory, () => snapshot, invalidate, new Set(), offhand)
    ]
    for (const [name, listener] of listeners) bot._client.on(name, listener)
    timer = setTimeout(() => finish(false), Math.max(1, Number(config?.craft?.confirmTimeoutMs) || 5000))
    try {
      // A container menu must close before the server answers for the player's
      // own menu; the player's own menu is only closed when the caller wants it.
      if (closed) bot.closeWindow(window)
      bot._client.write('window_click', { windowId: 0, stateId: -1, slot: -1, mouseButton: 0, mode: 0,
        changedSlots: [], cursorItem: emptyClickCursor })
    } catch { finish(false) }
  })
  // A PICKUP at slot -1 rereads the current menu without moving the cursor.
  click.inspect = (window, check, { stable = false } = {}) => click(window, -1, 0, 0, check, () => true, stable)
  click.close = async window => (await rereadPlayerMenu(window)).clean
  click.reread = window => rereadPlayerMenu(window, { answerWhenResponded: true, closeMenu: false })
  return click
}

module.exports = { createConfirmedWindowClicker }
