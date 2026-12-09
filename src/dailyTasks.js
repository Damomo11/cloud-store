const { webRemoteWindowView, waitForMenuUpdate, withMenuAction } = require('./menuView')

const DAILY_TASK_SLOTS = [12, 13, 14]

function parseDailyTasks (view) {
  if (!view || !/^[【[(（]?每日任务[】\])）]?$/.test(view.title.replace(/\s+/g, '')) || view.menuSlotCount <= 14) {
    throw new Error('未找到每日任务菜单，请稍后重试。')
  }
  const notice = view.slots.slice(0, view.menuSlotCount).find(item =>
    item && /未绑定主号/.test([item.customName, ...(item.lore || [])].join('\n')))
  if (notice) return [{ notice: '未绑定主号，请先在官网绑定主号，已绑定请稍后再试。' }]
  return DAILY_TASK_SLOTS.map(slot => {
    const item = view.slots[slot]
    const lines = (item?.lore || []).map(line => line.trim()).filter(Boolean)
    const progressLine = lines.find(line => /^进度\s*[:：]/.test(line))
    const progress = progressLine?.match(/^进度\s*[:：]\s*(\d+)\s*\/\s*(\d+)\s*$/)
    const description = lines.find(line => !/^(进度|奖励)\s*[:：]/.test(line) && !/领取|完成目标/.test(line))
    if (!item || !progress || Number(progress[2]) <= 0 || !description) throw new Error(`每日任务槽位 ${slot} 的内容尚未完整同步，请稍后重试。`)
    return {
      slot,
      description: description.replace(/\s+/g, ''),
      progress: `${progress[1]}/${progress[2]}`,
      claimed: lines.some(line => /已领取/.test(line)),
      canClaim: lines.some(line => /左键领取奖励/.test(line))
    }
  })
}

function formatDailyTask (task) {
  if (task.notice) return task.notice
  const status = task.claimed ? '已领取' : task.claimAttempted ? '领取待确认' : task.canClaim ? '待领取' : '未完成'
  return `${task.description}（${task.progress}）${status}`
}

async function queryDailyTasks (bot, options = {}) {
  return withMenuAction(bot, async () => {
    let ownedWindow = null
    const attempted = new Set()
    try {
      if (!bot.currentWindow) {
        await waitForMenuUpdate(bot, () => bot.chat('/daily'), { ...options, waitForChange: true })
        ownedWindow = bot.currentWindow
      }
      let tasks = parseDailyTasks(webRemoteWindowView(bot))
      if (tasks[0]?.notice) return tasks
      const window = bot.currentWindow
      const initial = tasks.map(task => task.description).join('|')
      const read = () => {
        if (bot.currentWindow !== window) throw new Error('每日任务菜单已关闭或切换，请重新查询确认领取情况。')
        const snapshot = webRemoteWindowView(bot)
        const current = parseDailyTasks(snapshot)
        if (current.map(task => task.description).join('|') !== initial) throw new Error('每日任务内容已变化，请重新查询。')
        return { snapshot, current }
      }
      for (const slot of DAILY_TASK_SLOTS) {
        const { current } = read()
        const task = current.find(task => task.slot === slot)
        if (!task.canClaim || task.claimed) continue
        // One interaction per claimable slot, with no automatic retries. A
        // successful click is not proof of payment; confirm using the lore.
        attempted.add(slot)
        try {
          await waitForMenuUpdate(bot, () => {
            const latest = read().current.find(task => task.slot === slot)
            if (latest.claimed || !latest.canClaim) throw new Error('任务领取状态已变化')
            return bot.clickWindow(slot, 0, 0)
          }, options)
          const confirmed = read().current.find(task => task.slot === slot)
          if (!confirmed.claimed) {
            await waitForMenuUpdate(bot, () => {}, { ...options, waitForChange: true })
            read()
          }
        } catch (error) {
          // Keep other slots available only if the original menu and task
          // identities are still intact. Never click into a replacement GUI.
          read()
          options.log?.(`每日任务槽位 ${slot} 领取未确认：${error?.message || error}`)
        }
      }
      tasks = read().current
      return tasks.map(task => ({
        ...task,
        claimAttempted: attempted.has(task.slot) && !task.claimed
      }))
    } finally {
      // Only close the valid daily menu opened by this command. A pre-existing
      // menu or a window the server switched to belongs to another workflow.
      if (ownedWindow && bot.currentWindow === ownedWindow) {
        try {
          parseDailyTasks(webRemoteWindowView(bot))
          if (typeof bot.closeWindow === 'function') await bot.closeWindow(ownedWindow)
        } catch {}
      }
    }
  })
}

// All game-facing output is a whisper to the authenticated command caller.
function whisperDailyTasks (bot, username, lines) {
  if (!/^[A-Za-z0-9_]{3,16}$/.test(username)) return
  const prefix = `/msg ${username} [${bot.username} 每日任务] `
  const size = 256 - prefix.length
  for (const line of lines) {
    const text = String(line).replace(/[\r\n\0]/g, ' ')
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(text.length, offset + size)
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
      bot.chat(prefix + text.slice(offset, end))
      offset = end
    }
  }
}

module.exports = { DAILY_TASK_SLOTS, parseDailyTasks, formatDailyTask, queryDailyTasks, whisperDailyTasks }
