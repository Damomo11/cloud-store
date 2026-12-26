const fs = require('node:fs')
const path = require('node:path')

const DEFAULT_CONFIG = {
  server: {
    host: '127.0.0.1',
    port: 25565,
    mergeOfflineIdentities: false,
    version: '1.21.11',
    locale: 'zh_CN',
    // 客户端视距（区块半径）。如同步或合成时边缘区块未加载，可适当调大。
    viewDistance: 6
  },
  admins: [],
  features: {
    subscriptions: false,
    referrals: false,
    dailyTasks: false,
    mods: false,
    botPlatform: false
  },
  momoOwner: '__momo__',
  web: {
    title: '云仓库',
    mods: [],
    enabled: true,
    host: '127.0.0.1',
    port: 8787,
    trustProxy: false,
    maxLoginFailures: 5,
    loginFailWindowMs: 600000,
    loginBlockMs: 600000,
    loginCodeTtlMs: 120000,
    sessionTtlMs: 2592000000,
    botPlatformUrl: '',
    botPlatformSsoSecretFile: 'data/bot-platform-sso.key',
    consoleLogLimit: 5000
  },
  storage: {
    autoRegister: true,
    defaultQuotaSlots: 270,
    defaultCustomWarehouseQuotaSlots: 270,
    maxCustomWarehousesPerPlayer: 3
  },
  commands: {
    home: '/home',
    tpa: '/tpa {player}',
    tpaccept: '/tpaccept {player}',
    tpacancel: '/tpacancel',
    msg: '/msg {player} {message}',
    publicFallback: false
  },
  timing: {
    homeWaitMs: 3500,
    homeTimeoutMs: 30000,
    pickupWindowMs: 10000,
    depositLeaveDistance: 4,
    postTeleportWaitMs: 1500,
    dropIntervalMs: 250,
    dropConfirmTimeoutMs: 5000,
    dropConfirmRounds: 3,
    withdrawConfirmPasses: 2,
    withdrawUncertainRetries: 2,
    quickShulkerOpenAttempts: 3,
    barrelEmptyRereadAttempts: 3,
    withdrawMaxMissingBarrels: 5,
    withdrawMaxUnlocatedBarrels: 12,
    unlocatedBarrelWaitMs: 5000,
    // 跨维度传送回家后，服务器区块数据可能晚于坐标到达。开桶前发现目标
    // 方块所在区块未加载时，最多等这么久（0 = 关闭，仍按原行为直接失败）。
    containerChunkWaitMs: 5000,
    pickupSettleMs: 3500,
    pickupStableMs: 700,
    containerSettleMs: 250,
    containerClickIntervalMs: 50,
    openContainerTimeoutMs: 8000,
    openContainerAttempts: 3,
    openContainerTimeoutsMs: [2000, 4000, 8000],
    inventoryUpdateTimeoutMs: 2000,
    pathTimeoutMs: 15000,
    pathProbeBudgetMs: 40,
    pathNoProgressMs: 4000,
    commandDedupeMs: 1500,
    publicCommandDedupeMs: 10000,
    // [mem] 内存水位日志间隔（进程级）：每 10 分钟一条 rss/heapUsed/external +
    // 每只 bot 已加载区块列数，排查 oomd 击杀与内存回归用（见 src/memStats.js）。置 0 关闭。
    memStatsLogMs: 600000,
    teleportRequestTimeoutMs: 15000,
    teleportDetectRadius: 8,
    reconnectDelayMs: 10000,
    // Servux litematics 通道（服务器装了 Servux 才可用）：同步仓库时隔空查木桶
    // 方块实体 NBT，替代逐桶跑路开箱。不可用/超时的桶自动回退开箱老路。
    // perTickPackets：每游戏刻（50ms）最多发几个查询包；maxInFlight：在途（已发
    // 未回）请求上限，达到就暂停发包等回包；requestTimeoutMs：单包等待上限。
    servux: {
      enabled: false,
      handshakeTimeoutMs: 5000,
      perTickPackets: 20,
      maxInFlight: 1000,
      requestTimeoutMs: 5000
    },
    // !热重载 等待所有机器人空闲的最长时间；超时后直接重启，进行中的任务会在重启后自动恢复。
    hotReloadIdleTimeoutMs: 600000,
    // !热重载 退出前是否由本进程自己拉起新代码进程。默认 false：推荐在 screen 循环/
    // systemd 等外层守护下跑，退出后由守护重新拉起，新进程留在原会话、日志可见。
    // 只有裸跑（无任何守护、进程退出后没人重启）才需要置 true。
    hotReloadSpawnSuccessor: false
  },
  travel: {
    cushion: {
      enabled: false,
      leaseTtlMs: 5000,
      clickIntervalMs: 50,
      mountTimeoutMs: 1500,
      landingTimeoutMs: 500,
      lateMountGraceMs: 1000,
      dismountTimeoutMs: 800,
      dismountAttempts: 2,
      // Shift 未获服务器确认时，依次尝试的下车方式：jump / interact。
      dismountFallbacks: [],
      maxHops: 128,
      progressEpsilon: 0.05,
      // 按机器人与坐垫碰撞箱的最近距离判定；5.2 对应中心距离约 6 格。
      interactionRange: 5.2
    }
  },
  debug: false,
  debugChat: false,
  debugRawChat: false,
  traceLog: {
    enabled: false,
    // 取货链路日志（logs/withdraw-trace-日期.jsonl）：记录取什么、定位到哪个木桶、
    // 打开后内容、拆盒过程、取出数量、放回结果和每个决策；排查取货失败时把日志发回即可。
    directory: 'logs',
    retentionDays: 14,
    runtimeIntervalMs: 5000
  },
  resourcePack: {
    autoAccept: false,
    loadLanguage: false
  },
  warehouse: {
    // Whether withdrawals may extract loose items from quick/openable shulker boxes.
    // Individual warehouses can override this setting in the admin panel.
    quickShulkerExtractionEnabled: false,
    layoutMode: 'normal',
    // 默认扫描半径，最大值由 maxSyncRadius 限定。
    defaultSyncRadius: 30,
    pickupRadius: 2,
    homeSkipRadius: 8,
    maxSyncRadius: 64,
    // !同步 的并行 bot 上限：0 = 不限（全部空闲 bot 参与分区扫描）。
    // 只影响扫描阶段；落账（重读+换记录+对账）仍由协调 bot 持仓库锁一次完成。
    maxParallelSyncBots: 0,
    maxEmptyDepositAttempts: 3,
    cylinder: {
      axis: 'x',
      tunnelCenter: {
        x: null,
        y: null,
        z: null
      },
      yOffsets: [0, -1, 1]
    },
    chestBlockNames: ['barrel']
  },
  language: {
    file: 'data/zh_cn.json'
  },
  aliases: {},
  craft: {
    // Master switch for the ported crafting feature.
    enabled: true,
    // Optional preferred crafting-table coordinate. When set, that block is
    // tried first; otherwise (or when unreachable) the bot autodiscovers the
    // nearest reachable crafting table around its home position.
    table: {
      x: null,
      y: null,
      z: null
    },
    // Autodiscovery search radius (blocks) around home when table is unset
    // or unreachable. Only loaded chunks are scanned.
    tableSearchRadius: 64,
    stonecutters: [], // 自动扫描仓库附近，也可登记两侧工作站坐标。
    parallelThreshold: 128,
    // Timeout budget for one craft batch; a confirmed and stored batch resets it.
    timeoutMs: 1200000
  }
}

function stripJsonComments (text) {
  let result = ''
  let inString = false
  let escaped = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]

    if (inString) {
      result += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }

    if (ch === '"') {
      inString = true
      result += ch
      continue
    }

    if (ch === '/' && next === '/') {
      i += 2
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++
      if (i < text.length) result += text[i]
      continue
    }

    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n' || text[i] === '\r') result += text[i]
        i++
      }
      i++
      continue
    }

    result += ch
  }

  return result
}

function isPlainObject (value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

// Only fill missing fields in memory. A partial file remains a partial file,
// including comments, explicit false/0 values and administrator overrides.
function applyMissingDefaults (target, defaults, prefix = '') {
  for (const [key, value] of Object.entries(defaults)) {
    const field = prefix + key
    if (!Object.hasOwn(target, key)) {
      target[key] = structuredClone(value)
    } else if (isPlainObject(value)) {
      if (!isPlainObject(target[key])) throw new Error(field + ' 必须是对象。')
      applyMissingDefaults(target[key], value, field + '.')
    } else if (Array.isArray(value) && !Array.isArray(target[key])) {
      throw new Error(field + ' 必须是数组。')
    } else if (typeof value === 'boolean' && typeof target[key] !== 'boolean') {
      throw new Error(field + ' 必须为 true 或 false。')
    }
  }
  return target
}

function parseConfigText (text, filePath = 'config.json') {
  try {
    const config = JSON.parse(stripJsonComments(text.replace(/^\uFEFF/, '')))
    if (!isPlainObject(config)) throw new Error('配置根节点必须是对象。')
    return config
  } catch (error) {
    throw new Error(filePath + ' 配置解析失败：' + error.message)
  }
}

function validateConfig (config) {
  for (const section of ['server', 'web']) {
    const { host, port } = config[section]
    if (typeof host !== 'string' || !host.trim()) throw new Error(section + '.host 不能为空。')
    if (!Number.isInteger(port) || port < (section === 'server' ? 1 : 0) || port > 65535) {
      throw new Error(section + '.port 端口无效。')
    }
  }
  if (typeof config.server.version !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(config.server.version)) {
    throw new Error('server.version 请填写 Minecraft Java 版版本号，例如 "1.21.11"。')
  }
  if (config.admins.some(name => typeof name !== 'string' || !name.trim())) throw new Error('admins 请填写游戏名数组。')
  if (typeof config.web.title !== 'string' || !config.web.title.trim()) throw new Error('web.title 不能为空。')
  if (!config.warehouse.chestBlockNames.length || config.warehouse.chestBlockNames.some(name => typeof name !== 'string' || !name.trim())) {
    throw new Error('warehouse.chestBlockNames 需要至少一种有效的容器名称。')
  }
  if (config.features.botPlatform && !/^https?:\/\//i.test(config.web.botPlatformUrl)) throw new Error('请配置 web.botPlatformUrl。')
  for (const key of ['defaultQuotaSlots', 'defaultCustomWarehouseQuotaSlots', 'maxCustomWarehousesPerPlayer']) {
    if (!Number.isSafeInteger(config.storage[key]) || config.storage[key] < 0) throw new Error('storage.' + key + ' 必须为非负整数。')
  }
  const local = config.commands.home === '' && config.commands.tpa === ''
  if ((config.commands.home === '') !== (config.commands.tpa === '')) {
    throw new Error('现场存取请将 commands.home 和 commands.tpa 同时设为空字符串。')
  }
  for (const key of ['home', 'tpa', 'tpaccept', 'tpacancel', 'msg']) {
    if (local && (key === 'home' || key === 'tpa')) continue
    const command = config.commands[key]
    if (['tpaccept', 'tpacancel'].includes(key) && command === '') continue
    if (typeof command !== 'string' || !command.startsWith('/') || /[\r\n]/.test(command)) throw new Error('commands.' + key + ' 必须是以 / 开头的单行命令。')
    if (['tpa', 'tpaccept', 'msg'].includes(key) && !command.includes('{player}')) throw new Error('commands.' + key + ' 缺少 {player}。')
    if (key === 'msg' && !command.includes('{message}')) throw new Error('commands.msg 缺少 {message}。')
  }
}

function loadConfig (configPath = path.resolve('config.json'), { create = false } = {}) {
  if (create && !fs.existsSync(configPath)) {
    fs.copyFileSync(path.join(__dirname, '..', 'config.example.json'), configPath, fs.constants.COPYFILE_EXCL)
    console.log('[config] 已生成 ' + configPath + '，请确认服务器地址、版本和管理员。')
  }
  const config = parseConfigText(fs.readFileSync(configPath, 'utf8'), configPath)
  const accountKeys = ['username', 'auth', 'password', 'profilesFolder', 'botName']
  if ('bots' in config || accountKeys.some(key => isPlainObject(config.server) && Object.hasOwn(config.server, key))) {
    console.warn('[config] 已忽略配置中的 Bot 登录信息。若数据库尚无账号，请使用 npm run bots -- import 后移除旧字段。')
    delete config.bots
    if (isPlainObject(config.server)) for (const key of accountKeys) delete config.server[key]
  }
  applyMissingDefaults(config, DEFAULT_CONFIG)
  validateConfig(config)
  return config
}

function loadOptionalConfig (configPath = path.resolve('config.json'), fallback = {}) {
  return fs.existsSync(configPath) ? loadConfig(configPath) : fallback
}

module.exports = { DEFAULT_CONFIG, loadConfig, loadOptionalConfig, parseConfigText, stripJsonComments }
