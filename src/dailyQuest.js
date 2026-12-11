const { queryDailyTasks, whisperDailyTasks } = require('./dailyTasks')

// 「做任务」：Bot 先读自己今天实际派到的每日任务（每台 Bot 3 个、服务器
// 随机派），跳过「正常游玩累计活跃」（挂着就涨），其余任务按平台管理员
// 配置的步骤执行（格式与自定义任务一致：{type:'command',command,args}/
// {type:'wait',ticks}），执行完重读菜单确认进度并领奖。没配置步骤的
// 任务直接跳过。步骤执行器由调用方注入（复用 executeCustomTask 的
// 命令白名单与校验），这里只做读任务→匹配→调度→汇报。

// 任务名匹配：管理员配置的 key 与服务器 lore 描述都按去空格比对，
// 「探索8个不同的区块」与「探索 8 个不同的区块」视为同一任务。
const normalizeQuestName = value => String(value || '').replace(/\s+/g, '')

function matchRecipe (recipes, description) {
  const key = normalizeQuestName(description)
  return Object.entries(recipes || {}).find(([name]) => normalizeQuestName(name) === key)?.[1] || null
}

// 自动跳过“正常游玩累计活跃”类任务：挂机即涨，无需步骤。
const AFK_TASK_PATTERN = /正常游玩|累计活跃/

function taskDone (task) {
  const match = String(task.progress || '').match(/^(\d+)\s*\/\s*(\d+)$/)
  return Boolean(match) && Number(match[1]) >= Number(match[2])
}

// 物资预检：扫这批步骤会消耗什么——「拿出/使用」要指定物品在背包，
// 「放置」要主手或背包有可放置方块（通用提示脚手架：搭路/垫脚最常用，
// 玩家口径按脚手架+金胡萝卜准备）。缺什么返回提示文案；全齐返回 null。
// 物品存在性判定与执行器同一套：hasItem 由调用方注入（commands.js 传
// findInventoryItem → normalizeItemId 别名表），「金胡萝卜」能对上背包里的
// golden_carrot——各写各的匹配会误报（2026-12-11 实锤：背包有金胡萝卜
// 却提示缺，因为预检只做文本匹配没走别名表）。
function questSuppliesNotice (bot, steps, hasItem) {
  // checkItem(bot, name)：判定背包里有没有该物品。正式链路由调用方注入
  // findInventoryItem（走 normalizeItemId 别名表，与「使用/拿出」执行器同
  // 一口径）；没有注入时按物品名宽松文本匹配兜底。
  const checkItem = typeof hasItem === 'function'
    ? hasItem
    : (bot2, name) => {
      const wanted = String(name || '').trim().toLowerCase()
      if (!wanted) return true
      const items = bot2.inventory?.items?.() || []
      return items.some(item => {
        const text = `${item.name || ''} ${item.displayName || ''} ${item.customName || ''}`.toLowerCase()
        return text.includes(wanted)
      })
    }
  const needed = new Set()
  let needBlocks = false
  let blockSteps = 0
  for (const step of steps || []) {
    if (step?.type !== 'command') continue
    if (['拿出', '使用', '丢弃'].includes(step.command) && step.args?.[0]) {
      needed.add(String(step.args[0]))
    }
    if (step.command === '放置') { needBlocks = true; blockSteps += 1 }
  }
  const missing = []
  if (needBlocks) {
    // 放置类步骤：执行器把主手物品放到目标位（不指定方块，实际都是脚手架
    // 搭路/垫脚）。2026-12-11 用户定口径：按脚手架检测数量，每个放置步骤
    // 预留 1 个、至少 3 个，不足 3 个就提示玩家准备——比原来的"背包有
    // 任意物品就放行"严，避免没脚手架白跑到一半放置失败。
    const countItem = item => Number(item?.count) > 0 ? Number(item.count) : 0
    const countName = item => {
      const name = String(item?.name || '')
      return name === 'scaffolding' || String(item?.displayName || '').includes('脚手架')
    }
    const held = countName(bot.heldItem) ? countItem(bot.heldItem) : 0
    const carried = (bot.inventory?.items?.() || []).filter(item => countName(item)).reduce((sum, item) => sum + countItem(item), 0)
    const required = Math.max(3, blockSteps)
    if (held + carried < required) missing.push(`脚手架（放置用，${required} 个，现有 ${held + carried} 个）`)
  }
  for (const name of needed) {
    if (/脚手架/.test(name)) continue
    if (!checkItem(bot, name)) missing.push(String(name))
  }
  if (!missing.length) return null
  return `请先给 Bot 准备：${missing.join('、')}，准备好后再发一次「做任务」。`
}

async function executeDailyQuests (bot, options = {}) {
  const dailyTaskOptions = options.dailyTaskOptions || {}
  const executeSteps = options.executeSteps || (async () => ({ failures: [] }))
  const log = options.log || (() => {})

  // 1) 读当前实际任务（含可领奖领取——queryDailyTasks 本来就领）。
  const initial = await queryDailyTasks(bot, { ...dailyTaskOptions, log })
  if (initial[0]?.notice) return { notice: initial[0].notice }

  const recipes = options.dailyTaskRecipes || {}
  const lines = []
  // 「做任务」今天要处理的任务：未完成、未领取、非“正常游玩”（挂着就涨）。
  const pending = () => initial.filter(task => !task.claimed && !taskDone(task) && !AFK_TASK_PATTERN.test(task.description))

  // 2) 优先「all」总步骤：管理员配的一份步骤能同时推进多个任务（如
  //    /rtp 一次顶探索+挖掘+活跃），配置了就直接执行这一份，不再逐任务
  //    匹配；没配 all 才按任务名逐个匹配（原有行为保留）。
  const allSteps = matchRecipe(recipes, 'all')
  if (allSteps && allSteps.length) {
    const open = pending()
    if (!open.length) return { lines: ['今日任务已全部领取。'] }
    // 物资预检：缺脚手架/食物等直接提示玩家准备，不白跑一遍步骤。
    const supplies = questSuppliesNotice(bot, allSteps, options.hasItem)
    if (supplies) return { lines: [supplies] }
    log(`[做任务] 按 all 总步骤执行（覆盖：${open.map(task => task.description).join('、')}）`)
    const result = await executeSteps(bot, { name: '每日任务-all', steps: allSteps, parameters: [] })
    const failures = result?.failures || []
    if (failures.length) {
      // 失败压缩成一条（数量+命令名去重）：whisper 刷长明细会被服务器反
      // 刷屏规则注意，平台日志也只留这一条。
      const byCommand = [...new Set(failures.map(failure => failure.command))].join('、')
      log(`[做任务] all 完成，${failures.length} 步未成功（${byCommand}）`)
      lines.push(`all 已执行，${failures.length} 步未成功（${byCommand}），继续确认任务进度…`)
    } else {
      log('[做任务] all 完成，全部步骤成功')
    }
    lines.push(`all 步骤已执行（${open.length} 个任务），等待服务器计数…`)
    await new Promise(resolve => setTimeout(resolve, Number(dailyTaskOptions.questSettleMs ?? 3000)))
    const final = await queryDailyTasks(bot, { ...dailyTaskOptions, log })
    if (final[0]?.notice) return { lines: [...lines, final[0].notice] }
    // 汇报本次盯着的任务：领取成功的报“已领取”，没达标的报进度。
    for (const task of final) {
      if (!open.some(entry => entry.slot === task.slot)) continue
      if (task.claimed) lines.push(`${task.description}（${task.progress}）已完成并领取`)
      else lines.push(`${task.description}（${task.progress}）${task.canClaim ? '已达标待领取，可再发一次每日任务' : '尚未完成，可能步骤不够'}`)
    }
    return { lines }
  }

  // 3) 逐任务匹配（未配 all 时）：未完成、非“正常游玩”、有配置步骤的。
  const quests = []
  const skipped = []
  for (const task of pending()) {
    const steps = matchRecipe(recipes, task.description)
    if (!steps || !steps.length) {
      skipped.push(task)
      continue
    }
    quests.push({ task, steps })
  }

  if (skipped.length) lines.push(`未配置步骤，跳过：${skipped.map(task => task.description).join('、')}`)

  // 4) 逐任务执行步骤（复用自定义任务执行器：同一套命令白名单）。
  for (const { task, steps } of quests) {
    // 物资预检：缺物品提示准备并跳过该任务（其他任务照常）。
    const supplies = questSuppliesNotice(bot, steps, options.hasItem)
    if (supplies) {
      lines.push(`${task.description}：${supplies}`)
      continue
    }
    log(`[做任务] ${task.description}（${task.progress}）开始执行 ${steps.length} 个步骤`)
    const result = await executeSteps(bot, { name: `每日任务-${task.description}`, steps, parameters: [] })
    const failures = result?.failures || []
    if (failures.length) {
      // 失败压缩成一条（数量+命令名去重），不再把每步明细刷进 whisper。
      const byCommand = [...new Set(failures.map(failure => failure.command))].join('、')
      log(`[做任务] ${task.description} 完成，${failures.length} 步未成功（${byCommand}）`)
      lines.push(`${task.description} 已执行，${failures.length} 步未成功（${byCommand}）`)
      continue
    }
    lines.push(`${task.description} 步骤已执行，等待服务器计数…`)
  }

  // 5) 全部执行完：等服务器计数，重读菜单确认并领取达标的。
  if (quests.length) {
    await new Promise(resolve => setTimeout(resolve, Number(dailyTaskOptions.questSettleMs ?? 3000)))
    const final = await queryDailyTasks(bot, { ...dailyTaskOptions, log })
    if (final[0]?.notice) return { lines: [...lines, final[0].notice] }
    for (const task of final) {
      if (task.claimed) {
        if (quests.some(quest => quest.task.slot === task.slot)) lines.push(`${task.description}（${task.progress}）已完成并领取`)
      }
    }
    // 步骤执行完仍没达标的任务原样汇报，让玩家知道还差什么。
    const stillOpen = final.filter(task => !task.claimed && quests.some(quest => quest.task.slot === task.slot))
    for (const task of stillOpen) {
      lines.push(`${task.description}（${task.progress}）${task.canClaim ? '已达标待领取，可再发一次每日任务' : '尚未完成，可能步骤不够'}`)
    }
    return { lines }
  }
  if (!lines.length) {
    return { lines: initial.filter(task => !task.claimed).length ? [] : ['今日任务已全部领取。'] }
  }
  return { lines }
}

// 「做任务」命令入口：白名单/超管可用，锁定与每日任务同口径。
async function handleDailyQuestCommand (bot, username, options = {}) {
  const whisper = options.whisper || whisperDailyTasks
  try {
    const result = await executeDailyQuests(bot, options)
    if (result.notice) {
      whisper(bot, username, [result.notice])
      return
    }
    const lines = result.lines?.length ? result.lines : ['今日没有需要做的任务。']
    whisper(bot, username, lines)
  } catch (error) {
    whisper(bot, username, [`做任务失败：${error?.message || error}`])
  }
}

module.exports = { executeDailyQuests, handleDailyQuestCommand, matchRecipe, normalizeQuestName, AFK_TASK_PATTERN, taskDone, questSuppliesNotice }
