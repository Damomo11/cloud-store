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
    // ownedWindow=当前读的窗口（含玩家预开的），selfOpened=本命令发 /daily
    // 打开的窗口对象，finally 只关自己开的；玩家预先打开的窗口不替玩家关。
    let ownedWindow = null
    let selfOpened = null
    const attempted = new Set()

    // 打开每日任务菜单（没有现成窗口时发 /daily）。领取奖励后服务器会自动
    // 关闭菜单：关窗不算失败，从这里重新拉菜单核对后继续处理。
    const openDailyMenu = async () => {
      if (!bot.currentWindow) {
        await waitForMenuUpdate(bot, () => bot.chat('/daily'), { ...options, waitForChange: true })
        selfOpened = bot.currentWindow
      }
      ownedWindow = bot.currentWindow
      return parseDailyTasks(webRemoteWindowView(bot))
    }

    // 读当前窗口的任务列表；窗口被服务器关掉时返回 null（调用方重开核对）。
    // 换成了别的菜单时抛错：绝不把替代 GUI 当每日任务读。
    const readCurrent = () => {
      if (!bot.currentWindow) return null
      try {
        return parseDailyTasks(webRemoteWindowView(bot))
      } catch (error) {
        if (ownedWindow && bot.currentWindow === ownedWindow) throw error
        throw new Error('每日任务菜单已关闭或切换，请重新查询确认领取情况。')
      }
    }

    const sameTasks = (a, b) =>
      Array.isArray(a) && Array.isArray(b) &&
      a.map(task => task.description).join('|') === b.map(task => task.description).join('|')

    let tasks
    try {
      tasks = await openDailyMenu()
      if (tasks[0]?.notice) return tasks
      // 点击领取后菜单可能被服务器关闭/重开；每次点击前都以当前窗口重立基准，
      // 但点击后窗口换成"别的菜单对象"时立即停止领取（防同形状替代 GUI 误点），
      // 已核对的结果照常返回。
      let replaced = false
      for (const slot of DAILY_TASK_SLOTS) {
        if (replaced) break
        let current = readCurrent()
        if (!current) {
          // 上一项领取后服务器关了菜单：重开再继续。
          tasks = await openDailyMenu()
          if (tasks[0]?.notice) return tasks
          current = readCurrent()
        }
        if (current[0]?.notice) return current
        if (!sameTasks(current, tasks)) throw new Error('每日任务内容已变化，请重新查询。')
        const task = current.find(task => task.slot === slot)
        if (!task || !task.canClaim || task.claimed) continue
        // One interaction per claimable slot, with no automatic retries. A
        // successful click is not proof of payment; confirm using the lore.
        try {
          await waitForMenuUpdate(bot, () => {
            const latest = readCurrent()?.find(task => task.slot === slot)
            if (!latest) throw new Error('任务菜单已关闭，未点击。')
            if (latest.claimed || !latest.canClaim) throw new Error('任务领取状态已变化')
            attempted.add(slot)
            return bot.clickWindow(slot, 0, 0)
          }, options)
          let confirmed = readCurrent()?.find(task => task.slot === slot)
          if (confirmed && !confirmed.claimed) {
            await waitForMenuUpdate(bot, () => {}, { ...options, waitForChange: true })
            confirmed = readCurrent()?.find(task => task.slot === slot)
          }
          if (confirmed?.claimed) {
            if (readCurrent()) tasks = readCurrent()
            continue
          }
          // 点击后菜单被服务器关掉（领奖即关）：重开核对领取结果。
          if (!bot.currentWindow) {
            const fresh = await openDailyMenu()
            if (fresh[0]?.notice) return fresh
            const rechecked = fresh.find(task => task.slot === slot)
            if (rechecked?.claimed) {
              tasks = fresh
              continue
            }
          }
          throw new Error('领取未确认')
        } catch (error) {
          // Keep other slots available only if the original menu and task
          // identities are still intact. Never click into a replacement GUI.
          if (bot.currentWindow && bot.currentWindow !== ownedWindow) {
            replaced = true
            options.log?.(`每日任务槽位 ${slot} 领取未确认：${error?.message || error}`)
            continue
          }
          // 我们自己菜单上的失败：关窗状态下先重开核对这一项再继续。
          if (!bot.currentWindow) {
            const fresh = await openDailyMenu()
            if (fresh[0]?.notice) return fresh
            const rechecked = fresh.find(task => task.slot === slot)
            if (rechecked?.claimed) {
              tasks = fresh
              continue
            }
          }
          options.log?.(`每日任务槽位 ${slot} 领取未确认：${error?.message || error}`)
        }
      }
      // 窗口被替换时绝不再读替代 GUI：以最后核对的基准返回。
      const final = replaced ? tasks : (readCurrent() || tasks)
      return final.map(task => ({
        ...task,
        claimAttempted: attempted.has(task.slot) && !task.claimed
      }))
    } finally {
      // Only close the valid daily menu opened by this command. A pre-existing
      // menu or a window the server switched to belongs to another workflow.
      if (selfOpened && bot.currentWindow === selfOpened) {
        try {
          parseDailyTasks(webRemoteWindowView(bot))
          if (typeof bot.closeWindow === 'function') await bot.closeWindow(selfOpened)
        } catch {}
      }
    }
  })
}

// All game-facing output is a whisper to the authenticated command caller.
function whisperDailyTasks (bot, username, lines, template = '/msg {player} {message}') {
  if (!/^[A-Za-z0-9_]{1,16}$/.test(username)) return
  const [before, after] = template.replaceAll('{player}', username).split('{message}')
  const prefix = `${before}[${bot.username} 每日任务] `
  const size = 256 - prefix.length - after.length
  if (size < 2) return
  for (const line of lines) {
    const text = String(line).replace(/[\r\n\0]/g, ' ')
    for (let offset = 0; offset < text.length;) {
      let end = Math.min(text.length, offset + size)
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
      bot.chat(prefix + text.slice(offset, end) + after)
      offset = end
    }
  }
}

module.exports = { DAILY_TASK_SLOTS, parseDailyTasks, formatDailyTask, queryDailyTasks, whisperDailyTasks }
