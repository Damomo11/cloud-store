const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const StoreDb = require('../src/db')
const CloudStoreWebServer = require('../src/webServer')
const { DEFAULT_CONFIG } = require('../src/config')
const {
  installConsoleLogBuffer,
  uninstallConsoleLogBuffer
} = require('../src/consoleLogBuffer')

function createFixture () {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-ai-debug-'))
  const config = structuredClone(DEFAULT_CONFIG)
  config.traceLog = { ...config.traceLog, directory: path.join(directory, 'logs') }
  const db = new StoreDb(path.join(directory, 'store.sqlite'), config)
  const server = new CloudStoreWebServer(db, config, () => null)
  server.requireAdmin = () => ({ username: 'admin', uuid: 'admin-uuid', isAdmin: true })
  return {
    directory,
    db,
    server,
    close: () => {
      db.close()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
}

test('console-logs supports level / keyword / since filters with matched count', () => {
  const fixture = createFixture()
  try {
    uninstallConsoleLogBuffer()
    installConsoleLogBuffer({ limit: 500 })
    console.log('普通信息行')
    console.warn('告警行 alpha')
    console.error('错误行 beta')
    const url = query => new URL(`http://localhost/api/admin/console-logs?${query}`)
    const all = fixture.server.apiAdminConsoleLogs({}, url('afterSeq=0'))
    assert.equal(all.ok, true)
    assert.ok(all.rows.length >= 3)
    assert.equal(all.matched, all.rows.length, 'no filter: matched equals returned rows')

    const warnOnly = fixture.server.apiAdminConsoleLogs({}, url('afterSeq=0&level=warn'))
    assert.ok(warnOnly.rows.every(row => row.level === 'warn'))
    assert.ok(warnOnly.rows.some(row => row.text.includes('alpha')))
    assert.equal(warnOnly.rows.some(row => row.text.includes('beta')), false)

    const keyword = fixture.server.apiAdminConsoleLogs({}, url('afterSeq=0&q=beta'))
    assert.ok(keyword.rows.some(row => row.text.includes('beta')))
    assert.equal(keyword.rows.some(row => row.level === 'log'), false)

    const sinceMs = Date.now() - 1000
    const fresh = fixture.server.apiAdminConsoleLogs({}, url(`afterSeq=0&sinceMs=${sinceMs}`))
    assert.ok(fresh.rows.length >= 1)
    assert.ok(fresh.rows.every(row => row.ts >= sinceMs))
    const future = fixture.server.apiAdminConsoleLogs({}, url(`afterSeq=0&sinceMs=${Date.now() + 60_000}`))
    assert.equal(future.rows.length, 0)

    const limited = fixture.server.apiAdminConsoleLogs({}, url('afterSeq=0&level=error&limit=1'))
    assert.ok(limited.rows.length <= 1)
    assert.equal(limited.filter.level, 'error', 'echoes the applied filter')
  } finally {
    uninstallConsoleLogBuffer()
    fixture.close()
  }
})

test('log-file grep mode matches lines with numbers, level/since filters and paging', () => {
  const fixture = createFixture()
  try {
    const logsDir = path.join(fixture.directory, 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    fs.writeFileSync(path.join(logsDir, 'withdraw-trace-2026-12-12.jsonl'), [
      '{"ts":"2026-12-12T01:00:00.000Z","level":"info","text":"start alpha"}',
      '{"ts":"2026-12-12T02:00:00.000Z","level":"error","text":"boom beta"}',
      '{"ts":"2026-12-12T03:00:00.000Z","level":"info","text":"retry alpha"}',
      '{"ts":"2026-12-12T04:00:00.000Z","level":"info","text":"done gamma"}'
    ].join('\n') + '\n', 'utf8')

    const grep = fixture.server.apiAdminLogFile(
      {},
      new URL('http://localhost/api/admin/log-file?name=withdraw-trace-2026-12-12.jsonl&q=alpha')
    )
    assert.equal(grep.mode, 'grep')
    assert.equal(grep.matched, 2)
    assert.deepEqual(grep.rows.map(row => row.line), [1, 3])
    assert.equal(grep.rows[0].text.includes('start alpha'), true)

    const level = fixture.server.apiAdminLogFile(
      {},
      new URL('http://localhost/api/admin/log-file?name=withdraw-trace-2026-12-12.jsonl&q=&level=error')
    )
    assert.equal(level.matched, 1)
    assert.equal(level.rows[0].line, 2)

    // sinceMs 收窄：只要 02:00 之后的行（含 level 过滤组合）
    const sinceMs = Date.parse('2026-12-12T02:30:00.000Z')
    const combined = fixture.server.apiAdminLogFile(
      {},
      new URL(`http://localhost/api/admin/log-file?name=withdraw-trace-2026-12-12.jsonl&q=a&sinceMs=${sinceMs}`)
    )
    assert.equal(combined.matched, 2)
    assert.deepEqual(combined.rows.map(row => row.line), [3, 4])

    // 分页：offset 翻页
    const paged = fixture.server.apiAdminLogFile(
      {},
      new URL('http://localhost/api/admin/log-file?name=withdraw-trace-2026-12-12.jsonl&q=a&limit=1&offset=1')
    )
    assert.equal(paged.rows.length, 1)
    assert.equal(paged.offset, 1)

    // 不传 q 走全文模式
    const full = fixture.server.apiAdminLogFile(
      {},
      new URL('http://localhost/api/admin/log-file?name=withdraw-trace-2026-12-12.jsonl')
    )
    assert.equal(full.mode, undefined)
    assert.ok(full.text.includes('done gamma'))
  } finally {
    fixture.close()
  }
})

test('log-file download streams the raw file with attachment headers', async () => {
  const fixture = createFixture()
  try {
    const logsDir = path.join(fixture.directory, 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    fs.writeFileSync(path.join(logsDir, 'errors.jsonl'), '{"entry":1}\n', 'utf8')
    const chunks = []
    let headers = null
    const res = new (require('node:stream').Writable)({
      write (data, encoding, callback) { chunks.push(Buffer.from(data)); callback() }
    })
    res.setHeader = () => {}
    res.writeHead = (status, map) => { headers = { status, map } }
    res.destroy = () => {}
    await new Promise((resolve, reject) => {
      res.on('finish', resolve)
      res.on('error', reject)
      fixture.server.downloadAdminLogFile(res, {}, new URL('http://localhost/api/admin/log-file/download?name=errors.jsonl'))
    })
    assert.equal(headers.status, 200)
    assert.equal(headers.map['Content-Type'], 'application/octet-stream')
    assert.match(headers.map['Content-Disposition'], /^attachment/)
    assert.equal(headers.map['Content-Length'], 12)
    assert.equal(Buffer.concat(chunks).toString(), '{"entry":1}\n')

    // 路径穿越在下载口同样被拦
    assert.throws(() => fixture.server.downloadAdminLogFile(
      { setHeader: () => {}, writeHead: () => {}, end: () => {} },
      {},
      new URL('http://localhost/api/admin/log-file/download?name=' + encodeURIComponent('../store.sqlite'))
    ), /无效的日志文件名|只允许读取 logs 目录/)
  } finally {
    fixture.close()
  }
})

test('ai-debug-prompt builds the full prompt with a 1-day session cookie', () => {
  const fixture = createFixture()
  try {
    const first = fixture.server.apiAdminAiDebugPrompt(
      {},
      new URL('http://localhost/api/admin/ai-debug-prompt?issue=momo%20取货失败')
    )
    assert.equal(first.ok, true)
    assert.match(first.cookie, /^cs_sid=[0-9a-f]+$/)
    assert.ok(first.sessionExpiresAt > Date.now() + 23 * 60 * 60 * 1000, 'expires about 1 day out')
    assert.ok(first.sessionExpiresAt <= Date.now() + 25 * 60 * 60 * 1000)
    assert.ok(first.prompt.includes('momo 取货失败'), 'issue line embedded')
    assert.ok(first.prompt.includes(first.cookie), 'prompt carries the temp cookie')
    // 提示词必须覆盖：终端日志、日志文件清单、grep、下载、木桶、单桶详情、库存、交易、命令、异常
    for (const marker of [
      '/api/admin/console-logs',
      '/api/admin/log-files',
      '/api/admin/log-file?name=',
      '/api/admin/log-file/download',
      '/api/admin/chests',
      '/api/admin/chest?chest=',
      '/api/admin/inventory',
      '/api/admin/transactions',
      '/api/admin/commands',
      '/api/admin/mismatches',
      '/api/admin/owners'
    ]) assert.ok(first.prompt.includes(marker), `prompt covers ${marker}`)
    // 取数原则：先条件后全量
    assert.ok(first.prompt.includes('不要一次全量拉取') || first.prompt.includes('按需取数'))

    // 会话真的能用：cookie 能查 console-logs（管理员接口）
    const sessions = [...fixture.server.sessions.entries()]
    assert.equal(sessions.length, 1)
    const [sid, session] = sessions[0]
    assert.equal(session.user.username, 'admin')
    assert.equal(session.aiDebug, true)
    assert.equal(first.cookie, `cs_sid=${sid}`)

    // 复用：不 regenerate 时同一个会话（重新生成提示词不换号）
    const again = fixture.server.apiAdminAiDebugPrompt({}, new URL('http://localhost/api/admin/ai-debug-prompt'))
    assert.equal(again.cookie, first.cookie)
    // regenerate=1 换新会话，旧的从内存表移除
    const regenerated = fixture.server.apiAdminAiDebugPrompt({}, new URL('http://localhost/api/admin/ai-debug-prompt?regenerate=1'))
    assert.notEqual(regenerated.cookie, first.cookie)
    assert.equal(fixture.server.sessions.has(first.cookie.slice('cs_sid='.length)), false)

    // persistWebSession 已把临时会话写入 web_sessions，过期即失效
    const hash = fixture.server.webSessionHash(regenerated.cookie.slice('cs_sid='.length))
    const row = fixture.db.db.prepare('SELECT owner_uuid, username, expires_at FROM web_sessions WHERE session_hash = ?').get(hash)
    assert.equal(row.username, 'admin')
    assert.ok(row.expires_at > Date.now() + 23 * 60 * 60 * 1000)
  } finally {
    fixture.close()
  }
})

test('ai-debug-prompt rejects non-admin sessions', () => {
  const fixture = createFixture()
  try {
    const saved = fixture.server.requireAdmin
    fixture.server.requireAdmin = () => { throw Object.assign(new Error('只有管理员可以打开管理界面。'), { status: 403 }) }
    assert.throws(() => fixture.server.apiAdminAiDebugPrompt(
      {},
      new URL('http://localhost/api/admin/ai-debug-prompt')
    ), /管理员/)
    fixture.server.requireAdmin = saved
  } finally {
    fixture.close()
  }
})
