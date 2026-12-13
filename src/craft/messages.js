'use strict'

const STATION_NAMES = {
  crafting: '工作台',
  crafting_table: '工作台',
  stonecutter: '切石机'
}

const EXACT_MESSAGES = new Map([
  ['crafting table window did not open', '工作台窗口未能打开。'],
  ['crafting table window could not be opened', '工作台窗口无法打开。'],
  ['crafting table is not configured', '未配置工作台坐标。'],
  ['crafting table autodiscovery has no scan origin (no bot position)', '无法自动寻找工作台：没有可用的扫描起点。'],
  ['crafting table autodiscovery is unavailable (no findBlocks)', '当前连接不支持自动寻找工作台。'],
  ['Warehouse.gotoNear is required for table navigation', '仓库导航组件不可用，无法前往工作台。'],
  ['no reachable crafting table: none configured and none discovered nearby', '附近没有可到达的工作台，也没有配置工作台坐标。'],
  ['cannot confirm crafting table arrival', '无法确认已经到达工作台。'],
  ['unexpected window before opening crafting table', '打开工作台前仍有未关闭的窗口。'],
  ['craft step must declare concrete inputs and requiresTable', '合成步骤缺少明确的原料或工作台要求。'],
  ['unsupported craft recipe type', '当前配方类型不支持自动合成。'],
  ['craft input must have one concrete name and a positive trigger count', '合成原料缺少明确物品或数量无效。'],
  ['invalid craft result count', '合成产物数量无效。'],
  ['craft batch trigger count must be a positive integer', '合成批次次数必须是正整数。'],
  ['no standard recipe matches the concrete input ids, counts, result and table requirement', '没有匹配当前原料、数量和产物要求的原版配方。'],
  ['server did not confirm inventory stack compaction', '服务器未确认背包物品合并。'],
  ['craft inventory stack compaction requires a complete inventory window', '合并背包物品需要完整的背包窗口。'],
  ['craft inventory stack compaction requires the player inventory window', '合并背包物品需要打开玩家背包窗口。'],
  ['craft inventory stack compaction requires an empty cursor', '合并背包物品前需要先清空光标。'],
  ['craft inventory stack compaction lost the player inventory window', '合并背包物品时丢失了玩家背包窗口。'],
  ['inventory stack compaction was not server-confirmed', '服务器未确认背包物品合并结果。'],
  ['inventory stack compaction exceeded its safety bound', '背包物品合并次数超过安全上限。'],
  ['inventory stack compaction changed item totals', '背包物品合并前后数量不一致。'],
  ['craft batch outputs cannot fit in the simulated inventory', '模拟背包无法容纳本批合成产物。'],
  ['craft wave simulation lost an input stack', '模拟合成批次时丢失了原料堆叠。'],
  ['craft wave baseline could not be replayed', '无法重建本批合成前的原料状态。'],
  ['craft batch cannot be staged as safe proportional grid waves', '本批原料无法安全分波放入合成格。'],
  ['craft batch wave plan became invalid before execution', '执行前合成批次计划已失效。'],
  ['craft wave outputs no longer fit in the open inventory', '当前背包已无法容纳本批合成产物。'],
  ['craft wave partial transfer did not confirm the exact source and target amounts', '服务器未确认合成格的准确转移数量。'],
  ['unexpected or unconfirmed craft result slot', '合成产物格状态异常或未获服务器确认。'],
  ['server result slot disagrees with the crafting window', '服务器返回的合成产物格与工作台窗口不一致。'],
  ['confirmed retained craft grid or wave inventory does not match the planned output', '服务器确认的合成格或背包产物与计划不一致。'],
  ['confirmed craft wave inventory does not match the planned output', '服务器确认的背包产物与计划不一致。'],
  ['inventory executor is busy', '合成执行器正忙，请稍后重试。'],
  ['craft click API is unavailable', '当前连接不支持合成点击操作。'],
  ['craft cannot drop items or use an unsupported click', '合成操作包含不支持的点击方式。'],
  ['invalid cursor parking range', '光标归位范围无效。'],
  ['no safe inventory space for craft cursor', '背包没有安全位置放置光标物品。'],
  ['authoritative craft server updates are unavailable', '当前连接无法接收服务器合成状态确认。'],
  ['authoritative crafting result slot was not confirmed', '服务器未确认合成产物格。'],
  ['proportional craft result slot still contains an item', '按比例合成的产物格仍有物品残留。'],
  ['server craft cursor still holds an item', '服务器显示合成光标仍持有物品。'],
  ['authoritative server craft inventory and cursor were not confirmed', '服务器未确认合成后的背包和光标状态。'],
  ['authoritative server craft inventory and cursor snapshot was not confirmed', '服务器未确认合成后的背包和光标快照。'],
  ['authoritative server craft inventory snapshot does not match the expected output', '服务器确认的背包产物与预期不一致。'],
  ['server craft inventory or cursor changed after the final snapshot', '最终快照之后服务器背包或光标又发生变化。'],
  ['craft requires a closed window, empty cursor and empty crafting grid', '合成前必须关闭窗口、清空光标并清空合成格。'],
  ['craft inventory must contain exactly the one-trigger inputs; historical inventory is not allowed', '合成前背包必须只包含本次所需的原料。'],
  ['invalid craft deadline', '合成超时时间无效。'],
  ['inventory changed before crafting', '开始合成前背包物品发生变化。'],
  ['multi-trigger craft could not be staged as a confirmed grid wave', '多批合成无法作为已确认的合成波次执行。'],
  ['unexpected physical craft inventory delta', '合成前后的背包实物数量异常。'],
  ['craft left an open window, cursor item or crafting-grid residue', '合成结束后仍有窗口、光标物品或合成格残留。'],
  ['craft terminal state must be completed or failed', '合成订单结束状态无效。'],
  ['cannot finish craft operation while held or pending items remain', '仍有待确认物品，不能结束合成订单。'],
  ['craft operation is not in crafting phase', '合成订单当前不在合成阶段。'],
  ['craft step does not match prepared pending step', '合成步骤与已准备的批次不一致。'],
  ['craft pending step is missing prepared snapshots or recipe deltas', '合成批次缺少已准备的快照或配方差异。'],
  ['craft before snapshot does not match held state', '合成前背包快照与记录不一致。'],
  ['craft step before snapshot does not match pending state', '合成步骤的背包快照与待处理记录不一致。'],
  ['craft consumed items do not match pending state', '合成消耗与待处理记录不一致。'],
  ['craft expected produced items must all include itemKey', '合成预期产物缺少物品标识。'],
  ['craft produced items do not match pending state', '合成产物与待处理记录不一致。'],
  ['craft partial settlement before snapshot does not match pending state', '部分结算的合成前快照与待处理记录不一致。'],
  ['craft after snapshot does not match held state', '合成后背包快照与记录不一致。'],
  ['craft step is missing stepId', '合成步骤缺少批次编号。'],
  ['craft step idempotency key payload mismatch', '合成步骤的幂等记录不一致。'],
  ['craft after snapshot does not match conversion', '合成后背包快照与配方转换不一致。'],
  ['craft operation data must be an object', '合成订单记录格式无效。'],
  ['craft operation held data must be an array', '合成订单的背包记录格式无效。'],
  ['craft operation pending data must be an object or null', '合成订单的待处理记录格式无效。'],
  ['craft operation stepIndex must be a nonnegative safe integer', '合成订单的步骤位置无效。'],
  ['craft operation progress must be an object or null', '合成订单的进度记录格式无效。'],
  ['craft operation progress must contain nonnegative safe integers', '合成订单的进度数值无效。'],
  ['craft operation is missing id', '合成订单缺少编号。'],
  ['craft operation id must start with craft:', '合成订单编号格式无效。'],
  ['craft operation is missing botId', '合成订单缺少机器人标识。'],
  ['craft owner is missing uuid', '合成订单缺少仓库主人。'],
  ['craft allocation owner does not match operation owner', '合成原料归属与订单主人不一致。'],
  ['craft source-box reservation does not match its source item', '潜影盒原料预留与源盒不一致。'],
  ['invalid craft source-box allocation', '潜影盒原料分配数据无效。'],
  ['craft operation is missing id or owner', '合成订单缺少编号或主人。'],
  ['invalid persisted craft source-box reservation', '已保存的潜影盒原料预留无效。'],
  ['craft expected produced items must be an array', '合成预期产物记录格式无效。'],
  ['produced item is missing itemId', '合成产物缺少物品标识。'],
  ['craft physical baseline lacks input', '合成实物基线缺少原料记录。'],
  ['craft step is missing stepId', '合成步骤缺少批次编号。'],
  ['inventory executor is busy', '合成执行器正忙，请稍后重试。'],
  ['server did not confirm the craft window click and cursor', '服务端未确认槽位变化和光标状态。'],
  ['craft window closed before server confirmation', '服务端在确认操作前关闭了窗口。'],
  ['confirmed craft click lost its inventory window', '合成操作前窗口已改变。'],
  ['confirmed craft shift-click requires an expected server state', '整组转移缺少服务端结果校验。'],
  ['quick-box source slot changed or was selected for transfer', '源盒槽位已改变。'],
  ['quick-box source identity changed between clicks', '连续点击之间的源盒身份已改变。'],
  ['invalid packing protocol slot', '服务端槽位数据无效。'],
  ['invalid packing item', '服务端物品数据无效。'],
  ['invalid craft inventory snapshot', '合成背包快照无效。'],
  ['invalid craft inventory snapshot total', '合成背包快照总数无效。'],
  ['invalid craft withdrawal allocation', '合成取料分配数据无效。'],
  ['invalid craft withdrawal allocation total', '合成取料分配总数无效。'],
  ['craft deadline timeout', '合成任务超时。'],
  ['craft cancelled', '合成任务已取消。'],
  ['craft failed', '合成执行失败。'],
  ['reservation.amount must be a positive integer', '预留数量必须是正整数。'],
  ['unsupported craft snapshot format', '合成快照格式不受支持。'],
  ['invalid persisted craft snapshot quantity', '已保存的合成快照数量无效。'],
  ['invalid craft stack transfer', '合成物品转移数量无效。']
])

const PATTERN_MESSAGES = [
  [/^没有已验证的容器站位：(.*)$/i, (_, cause) => `没有找到可安全打开木桶的站位（${localizeCause(cause)}）。`],
  [/^no reachable crafting table among (\d+) candidate\(s\): (.*)$/i, (_, count, cause) => `附近 ${count} 个候选工作台均不可到达：${localizeCause(cause)}。`],
  [/^unexpected workstation window: (.*)$/i, (_, station) => `打开了意外的工作站窗口：${stationName(station)}。`],
  [/^craft output item id (\d+) is unknown$/i, (_, id) => `无法识别合成产物物品编号 ${id}。`],
  [/^cannot request a fresh craft window snapshot: (.*)$/i, () => '无法请求新的服务端窗口快照。'],
  [/^cannot decode confirmed craft window: (.*)$/i, () => '无法读取服务端窗口快照；服务端返回的数据格式不完整。'],
  [/^server did not confirm clearing crafting grid slot (\d+)$/i, (_, slot) => `服务器未确认已清空合成格第 ${slot} 格。`],
  [/^server did not confirm the proportional crafting grid$/i, () => '服务器未确认合成格中的原料放置结果。'],
  [/^server did not confirm the crafting window after shift-click$/i, () => '服务器未确认整组领取合成产物后的窗口状态。'],
  [/^server did not confirm collection of the residual crafting result$/i, () => '服务器未确认已领取合成产物格的残留物品。'],
  [/^(crafting_table|stonecutter) block is missing or changed$/i, (_, station) => `${stationName(station)}方块不存在或已被替换。`],
  [/^(crafting_table|stonecutter) remains out of reach after navigation$/i, (_, station) => `到达后仍然够不到${stationName(station)}。`],
  [/^craft wave (\d+)\+(\d+) cannot be placed from confirmed inventory stacks$/i,
    (_, completed, next) => `已确认的背包物品无法继续放置第 ${completed}+${next} 次合成原料。`],
  [/^fragmented proportional placement requires (\d+) clicks$/i, (_, clicks) => `拆分投放原料需要 ${clicks} 次点击，超过安全上限。`],
  [/^proportional craft left (.*) residual$/i, (_, items) => `按比例合成后仍有残留：${items}。`],
  [/^no reachable crafting table among (\d+) candidate\(s\)$/i, (_, count) => `附近 ${count} 个候选工作台均不可到达。`],
  [/^craft operation not found: (.*)$/i, (_, id) => `找不到合成订单：${id}。`],
  [/^craft operation is already (.*)$/i, (_, state) => `合成订单已处于${operationState(state)}状态。`],
  [/^craft reservation would become negative: (.*)$/i, (_, item) => `合成预留数量不足：${item}。`],
  [/^craft reservation amount must be a safe integer: (.*)$/i, (_, item) => `合成预留数量无效：${item}。`],
  [/^craft consumption exceeds reservation: (.*)$/i, (_, item) => `合成消耗超过预留：${item}。`],
  [/^craft before snapshot lacks consumed item: (.*)$/i, (_, item) => `合成前背包缺少待消耗物品：${item}。`],
  [/^craft partial settlement consumed more than the batch withdrew: (.*)$/i, (_, item) => `部分结算消耗超过本批取料：${item}。`],
  [/^craft source-box reservation is missing from inventory: (.*)$/i, (_, item) => `潜影盒原料预留不在库存中：${item}。`],
  [/^craft reservation references an unknown item: (.*)$/i, (_, item) => `合成预留引用了未知物品：${item}。`],
  [/^craft source box is missing from the item catalog: (.*)$/i, (_, item) => `物品目录中找不到潜影盒源盒：${item}。`],
  [/^invalid craft source-box content amount: (.*)$/i, (_, item) => `潜影盒内容数量无效：${item}。`],
  [/^craft operation (.*) has invalid persisted (.*): (.*)$/i, (_, id, field) => `合成订单 ${id} 的已保存${field === 'reservation data' ? '预留数据' : '记录'}无效。`],
  [/^craft operation (.*) has invalid persisted reservation data$/i, (_, id) => `合成订单 ${id} 的已保存预留数据无效。`],
  [/^the close snapshot probe never drops or clears a server cursor when close is ignored$/i, () => '关闭窗口未获服务器确认，光标物品保持原样。'],
  [/^craft snapshot catalog metadata is missing: (.*)$/i, (_, item) => `合成快照缺少物品目录信息：${item}。`]
]

function hasChinese (value) {
  return /[\u3400-\u9fff]/.test(String(value || ''))
}

function isRawIdentifier (value) {
  return /^[a-z0-9_.:/-]+$/.test(String(value || '').trim())
}

function isLocalizedDisplayName (value) {
  const text = String(value || '').trim()
  return hasChinese(text) || /^[A-Z0-9][A-Z0-9 +/&._-]*$/.test(text)
}

function itemIdFromValue (value) {
  if (value && typeof value === 'object') {
    return String(value.itemId || value.name || value.itemKey || '').split('|')[0]
  }
  return String(value || '').trim().replace(/^#/, '').split('|')[0]
}

function itemLabel (catalog, value) {
  if (value == null || value === '') return '未知物品'
  const objectLabel = value && typeof value === 'object' ? String(value.displayName || '').trim() : ''
  if (objectLabel && !isRawIdentifier(objectLabel) && isLocalizedDisplayName(objectLabel)) return objectLabel
  const id = itemIdFromValue(value)
  if (!id) return '未知物品'
  if (hasChinese(id)) return id
  const simple = id.replace(/^minecraft:/, '')
  const station = STATION_NAMES[simple]
  if (station) return station
  const normalized = `minecraft:${simple}`
  let translated = String(catalog?.localizedNames?.get?.(normalized) || '').trim()
  if (!translated) {
    try {
      translated = String(catalog?.getDisplayName?.(normalized) || '').trim()
    } catch {}
  }
  if (translated && translated !== simple && isLocalizedDisplayName(translated)) return translated
  return '未知物品'
}

function stationName (value) {
  const raw = String(value || '').replace(/^minecraft:/, '').split('|')[0]
  return STATION_NAMES[raw] || '工作站'
}

function operationState (value) {
  const state = String(value || '').toLowerCase()
  if (state === 'completed' || state === 'complete') return '已完成'
  if (state === 'failed') return '失败'
  if (state === 'running') return '执行中'
  return '结束'
}

function localizeCause (value) {
  const message = String(value || '').trim()
  if (!message) return '未知原因'
  return message
    .replace(/\bnavigation failed\b/gi, '导航失败')
    .replace(/\bno_openable_stand\b/gi, '附近没有可安全站立的交互位置')
    .replace(/\bunsupported_feet\b/gi, '脚部位置不可用')
    .replace(/\bpathfinder_unavailable\b/gi, '寻路组件不可用')
    .replace(/\bplanned_stand_not_reached\b/gi, '没有走到计划站位')
}

function replaceKnownItemIds (catalog, message) {
  return String(message || '').replace(/\b(?:minecraft:)?[a-z0-9_]+(?:\|[0-9a-f]{6})?\b/gi, token => {
    if (token.includes('|')) {
      const label = itemLabel(catalog, token)
      return label === '未知物品' ? '未知物品' : label
    }
    const simple = token.replace(/^minecraft:/, '')
    if (/\d/.test(simple) || simple.length < 2) return token
    const label = itemLabel(catalog, token)
    return label === '未知物品' ? token : label
  })
}

function hasUntranslatedEnglish (message) {
  const text = String(message || '').replace(/!合成恢复|!合成清空|!清空背包/g, '')
  const words = text.match(/[A-Za-z]{3,}/g) || []
  if (!words.length) return false
  if (!hasChinese(text)) return true
  return words.some(word => !/^[A-Z]{2,5}$/.test(word))
}

function localizeCraftMessage (catalog, value) {
  const playerMessage = value && typeof value === 'object' ? String(value.playerMessage || '').trim() : ''
  const raw = String(playerMessage || value?.message || value?.originalMessage || value || '').trim()
  if (!raw) return '合成执行未完成，请稍后重试。'
  const exactKey = raw.replace(/[.。]$/, '').toLowerCase()
  let message = EXACT_MESSAGES.get(raw) || EXACT_MESSAGES.get(exactKey) || raw
  for (const [pattern, render] of PATTERN_MESSAGES) {
    const match = pattern.exec(message)
    if (match) {
      message = render(...match)
      break
    }
  }
  message = localizeCause(message)
  message = replaceKnownItemIds(catalog, message)
  if (hasUntranslatedEnglish(message)) {
    const context = hasChinese(raw) && !hasUntranslatedEnglish(raw) ? `${raw}；` : ''
    return `${context}合成执行未完成，请稍后重试；若问题持续，请执行 !合成恢复 并联系管理员。`
  }
  return message
}

function formatPlanGap (catalog, row) {
  return `${itemLabel(catalog, row?.displayName ? row : row?.name || row?.itemId || row?.item)} ×${Number(row?.quantity || row?.qty || 0)}`
}

module.exports = {
  itemLabel,
  stationName,
  localizeCraftMessage,
  formatPlanGap
}
