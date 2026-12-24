const fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const path = require('node:path')

const DEFAULT_CONFIG = {
  bots: [],
  server: {
    host: '127.0.0.1',
    port: 25565,
    username: '',
    botName: 'NanKinz1',
    auth: 'microsoft',
    password: '',
    profilesFolder: 'auth-cache',
    version: '1.21.11',
    locale: 'zh_CN',
    // 客户端视距（区块半径）。mineflayer 默认 'far'（12 区块 = 192 格），2026-12 起
    // 收敛到 6（96 格）：4 只 bot 同进程共占 ~1.3GB，世界数据是大头；仓库常驻范围
    // ±15 格、盘点/合成扫描半径 ≤64 格，96 格加载半径已含余量，面积只剩 25%。
    // 若同步/合成出现边缘区块未加载类症状，在 config 里调回 8 即可，无需改码。
    viewDistance: 6
  },
  admins: [],
  momoOwner: '__momo__',
  web: {
    enabled: true,
    host: '127.0.0.1',
    port: 8787,
    trustProxy: false,
    maxLoginFailures: 5,
    loginFailWindowMs: 600000,
    loginBlockMs: 600000,
    loginCodeTtlMs: 120000,
    sessionTtlMs: 2592000000,
    botPlatformUrl: 'http://127.0.0.1:8788',
    botPlatformSsoSecretFile: 'data/bot-platform-sso.key',
    consoleLogLimit: 5000
  },
  storage: {
    defaultQuotaSlots: 270,
    defaultCustomWarehouseQuotaSlots: 270,
    maxCustomWarehousesPerPlayer: 3
  },
  commands: {
    home: '/home ck',
    // 2026-12 服务器 tpa 插件改版：请求与取消同一套 /tsl tpa 语法族（取消
    // 语法已实测抓包为 /tsl tpa cancel <目标>）。旧部署可在 config 覆盖回
    // /tpa {player}。
    tpa: '/tsl tpa {player}',
    tpaccept: '/tpaccept {player}',
    // 传送请求 15 秒超时后主动撤回：不撤回的话玩家侧会一直挂着过期请求，
    // 手滑接受会把机器人传送到不合适的时机（比如正跑着别人的单）。
    // 默认语法跟随服务端插件（/tsl tpa cancel <目标>，2026-12 tpa 消息改版后
    // 服务器自己下发的「取消请求」按钮指令），插件不同可在 config 覆盖。
    tpacancel: '/tsl tpa cancel {player}',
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
      enabled: true,
      handshakeTimeoutMs: 5000,
      // 实测通道吞吐 ~600 个/秒、基线往返 52ms（2026-11 线上测速 2000/2000 零失败），
      // 每刻 20 个（400/秒）仍有充足余量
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
      enabled: true,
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
  debug: true,
  debugChat: true,
  debugRawChat: false,
  traceLog: {
    // 取货链路日志（logs/withdraw-trace-日期.jsonl）：记录取什么、定位到哪个木桶、
    // 打开后内容、拆盒过程、取出数量、放回结果和每个决策；排查取货失败时把日志发回即可。
    enabled: true,
    directory: 'logs',
    retentionDays: 14,
    runtimeIntervalMs: 5000
  },
  resourcePack: {
    autoAccept: true
  },
  warehouse: {
    // Whether withdrawals may extract loose items from quick/openable shulker boxes.
    // Individual warehouses can override this setting in the admin panel.
    quickShulkerExtractionEnabled: true,
    layoutMode: 'normal',
    // 默认同步距离 16→30（2026-11-17 所有者拍板）：扩大默认盘点覆盖半径，
    // 给箱子视图不稳时的边缘覆盖留冗余；上限 maxSyncRadius=64 内。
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
  // Synthesis (ported from olela bot, 2026-11-02).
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

// servux 参数曾以旧默认值自动补写进线上 config.json；新默认值上线后自动升级，
// 只迁移「恰好等于旧默认值」的字段，用户手动改成其他值的保留不动。
const STALE_SERVUX_DEFAULTS = [
  ['perTickPackets', 4, 20],
  ['maxInFlight', 100, 1000]
]

function upgradeStaleServuxDefaults (config) {
  const upgrades = []
  const servux = config?.timing?.servux
  if (!servux || typeof servux !== 'object') return upgrades
  for (const [key, oldValue, newValue] of STALE_SERVUX_DEFAULTS) {
    if (servux[key] === oldValue) {
      servux[key] = newValue
      upgrades.push(`timing.servux.${key}: ${oldValue} → ${newValue}`)
    }
  }
  return upgrades
}

function normalizeConfig (config) {
  if (config?.server && config.server.auth !== 'microsoft') {
    console.warn('[config] only Microsoft OAuth2 is supported; auth has been set to microsoft in memory')
    config.server.auth = 'microsoft'
  }
  if (config?.web && typeof config.web.dashboardUrl === 'string' && !config.web.dashboardUrl.trim()) {
    delete config.web.dashboardUrl
  }
  upgradeStaleServuxDefaults(config)
  return config
}

function isPlainObject (value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cloneConfigValue (value) {
  if (Array.isArray(value)) return value.map(cloneConfigValue)
  if (isPlainObject(value)) {
    const result = {}
    for (const [key, child] of Object.entries(value)) result[key] = cloneConfigValue(child)
    return result
  }
  return value
}

function applyMissingDefaults (target, defaults, prefix = '') {
  const added = []
  if (!isPlainObject(target)) return added

  for (const [key, value] of Object.entries(defaults)) {
    const fullKey = prefix ? `${prefix}.${key}` : key
    if (!Object.prototype.hasOwnProperty.call(target, key)) {
      target[key] = cloneConfigValue(value)
      added.push(fullKey)
      continue
    }
    if (isPlainObject(target[key]) && isPlainObject(value)) {
      added.push(...applyMissingDefaults(target[key], value, fullKey))
    }
  }

  return added
}

function backupPathForConfig (configPath) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
  return `${configPath}.bak-${stamp}`
}

function formatConfigFile (config) {
  return [
    '// Runtime config. Auto-updated by cloud-store; existing values are preserved.',
    '// Add web.dashboardUrl only when you need to show a public tunnel/proxy URL.',
    `${JSON.stringify(config, null, 2)}\n`
  ].join('\n')
}

// 检测文件文本里是否还留着旧默认值（normalizeConfig 已在内存中升级，此处只为
// 触发文件写回持久化）。key 名全配置唯一，宽松匹配安全。
function detectStaleServuxInText (text) {
  const upgrades = []
  for (const [key, oldValue, newValue] of STALE_SERVUX_DEFAULTS) {
    if (new RegExp(`"${key}"\\s*:\\s*${oldValue}\\b`).test(text)) {
      upgrades.push(`timing.servux.${key}: ${oldValue} → ${newValue}`)
    }
  }
  return upgrades
}

function autoUpdateConfigFile (configPath, config, originalText) {
  const staleUpgrades = detectStaleServuxInText(originalText)
  const added = applyMissingDefaults(config, DEFAULT_CONFIG)
  if (!added.length && !staleUpgrades.length) return { changed: false, added }

  const backupPath = backupPathForConfig(configPath)
  const mode = fs.statSync(configPath).mode & 0o777
  fs.writeFileSync(backupPath, originalText, { mode, encoding: 'utf8' })
  const tempPath = `${configPath}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tempPath, formatConfigFile(config), { flag: 'wx', mode, encoding: 'utf8' })
    fs.renameSync(tempPath, configPath)
  } finally {
    fs.rmSync(tempPath, { force: true })
  }
  if (staleUpgrades.length) {
    console.log(`[config] upgraded stale servux defaults: ${staleUpgrades.join(', ')}`)
  }
  console.log(`[config] added missing config fields: ${added.join(', ')}`)
  console.log(`[config] backup written to ${backupPath}`)
  return { changed: true, added, backupPath }
}

function parseConfigText (text, filePath = 'config.json') {
  try {
    return normalizeConfig(JSON.parse(stripJsonComments(text)))
  } catch (error) {
    throw new Error(`${filePath} 配置解析失败：${error.message}`)
  }
}

function loadConfig (configPath = path.resolve(process.cwd(), 'config.json'), options = {}) {
  if (!fs.existsSync(configPath)) {
    throw new Error('找不到 config.json，请复制 config.example.json 后填写服务器配置。')
  }
  const text = fs.readFileSync(configPath, 'utf8')
  const config = parseConfigText(text, configPath)
  if (options.autoUpdate) autoUpdateConfigFile(configPath, config, text)
  return config
}

function loadOptionalConfig (configPath = path.resolve(process.cwd(), 'config.json'), fallback = {}) {
  if (!fs.existsSync(configPath)) return fallback
  return loadConfig(configPath, { autoUpdate: false })
}

module.exports = {
  DEFAULT_CONFIG,
  applyMissingDefaults,
  autoUpdateConfigFile,
  loadConfig,
  loadOptionalConfig,
  parseConfigText,
  stripJsonComments
}
