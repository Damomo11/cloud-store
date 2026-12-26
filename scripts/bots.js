const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline/promises')
const Database = require('better-sqlite3')
const { parseConfigText } = require('../src/config')
const { BotAccountStore, createManagedAccount, importLegacyAccounts } = require('../src/botAccounts')

const usage = `用法
  npm run bots
  npm run bots -- list
  npm run bots -- add offline <游戏名> [Bot标识]
  npm run bots -- add microsoft <Bot标识>
  npm run bots -- remove <Bot标识>
  npm run bots -- import [旧配置路径]`

function list (store) {
  const accounts = store.listBotAccounts()
  if (!accounts.length) console.log('尚未添加 Bot。')
  for (const { botName, auth, username, enabled } of accounts) {
    const mode = auth === 'offline' ? '离线 · ' + username : 'Microsoft'
    console.log(`${botName}  ${mode}  ${enabled ? '已启用' : '已停用'}`)
  }
}

async function prompt (store) {
  list(store)
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const ask = async text => (await rl.question(text)).trim()
  try {
    const choice = await ask('\n1 添加离线 Bot   2 添加 Microsoft Bot   3 移除 Bot   4 导入旧配置   回车退出\n请选择 > ')
    if (!choice) return []
    if (choice === '1') {
      const username = await ask('离线游戏名 > ')
      const botName = await ask('Bot 标识（回车沿用游戏名）> ')
      return ['add', 'offline', username, botName || username]
    }
    if (choice === '2') return ['add', 'microsoft', await ask('Bot 标识（无需邮箱）> ')]
    if (choice === '3') {
      const name = await ask('要移除的 Bot 标识 > ')
      if ((await ask('确认移除 ' + name + '？[y/N] ')).toLowerCase() !== 'y') return []
      return ['remove', name]
    }
    if (choice === '4') return ['import', await ask('旧配置路径（默认 config.json）> ')]
    throw new Error('请选择 1–4。')
  } finally {
    rl.close()
  }
}

async function main (args) {
  if (args[0] === '--help' || args[0] === 'help' || args[0] === '-h') return console.log(usage)
  const directory = path.resolve('data')
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new Database(path.join(directory, 'cloud-store.sqlite'))
  try {
    const store = new BotAccountStore(db)
    if (!args.length) {
      if (!process.stdin.isTTY) {
        list(store)
        return console.log(usage)
      }
      args = await prompt(store)
      if (!args.length) return
    }
    const [command, first, second, third] = args
    if (command === 'list' && args.length === 1) return list(store)
    if (command === 'add' && first === 'offline' && [3, 4].includes(args.length)) {
      createManagedAccount(store, { auth: first, username: second, botName: third || second })
      console.log('已添加离线 Bot。请确认服务器有可靠的玩家身份验证。')
    } else if (command === 'add' && first === 'microsoft' && args.length === 3) {
      createManagedAccount(store, { auth: first, botName: second })
      console.log('已添加 Microsoft Bot。首次启动后，请按终端提示完成设备码授权。')
    } else if (command === 'remove' && args.length === 2) {
      const account = store.listBotAccounts().find(row => row.botName === first)
      if (!account) throw new Error('找不到此 Bot 标识，请用 list 核对大小写。')
      store.deleteBotAccount(account.id)
      console.log('已移除 Bot。现有库存、任务及本地授权缓存均保留。')
    } else if (command === 'import' && args.length <= 2) {
      const file = path.resolve(first || 'config.json')
      const config = parseConfigText(fs.readFileSync(file, 'utf8'), file)
      const imported = importLegacyAccounts(store, config)
      console.log('已导入 ' + imported.length + ' 个 Bot。请确认能正常登录后移除配置中的旧账号字段。')
    } else {
      throw new Error(usage)
    }
    console.log('启动或重启服务后生效。')
  } finally {
    db.close()
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
