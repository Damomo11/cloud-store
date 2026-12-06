const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { ServuxClient } = require('../src/servux')
const Warehouse = require('../src/warehouse')
const { DEFAULT_CONFIG } = require('../src/config')

test('Servux 共用一次握手，销毁立即唤醒等待者并清除监听器', async () => {
  const protocol = new EventEmitter()
  let sent = 0
  protocol.write = () => { sent++ }
  for (let n = 0; n < 5; n++) {
    const client = new ServuxClient(protocol, { handshakeTimeoutMs: 60000 })
    const waiting = [client.handshake(), client.handshake()]
    assert.equal(protocol.listenerCount('custom_payload'), 1)
    client.destroy()
    assert.deepEqual(await Promise.all(waiting), [false, false])
    assert.equal(protocol.listenerCount('custom_payload'), 0)
    assert.equal(await client.handshake(), false)
  }
  assert.equal(sent, 10)
})

test('隔空扫描中途出错释放挂起握手和监听器', async () => {
  const protocol = new EventEmitter(); protocol.write = () => {}
  const warehouse = new Warehouse({ _client: protocol }, {}, {}, structuredClone(DEFAULT_CONFIG))
  let waiting
  warehouse.scanServuxBlocks = async client => {
    waiting = client.handshake()
    throw new Error('扫描中断')
  }
  await assert.rejects(warehouse.tryServuxScan([]), /扫描中断/)
  assert.equal(await waiting, false)
  assert.equal(protocol.listenerCount('custom_payload'), 0)
})

test('掉线会终止握手，在途与排队的坐标均结束等待', async () => {
  const protocol = new EventEmitter(); protocol.write = () => {}
  const warehouse = new Warehouse({ _client: protocol }, {}, {}, structuredClone(DEFAULT_CONFIG))
  const waiting = warehouse.tryServuxScan([])
  warehouse.invalidateConnection('test disconnect')
  await assert.rejects(waiting, /连接已失效/)
  assert.equal(protocol.listenerCount('custom_payload'), 0)
  const client = new ServuxClient(protocol, { maxInFlight: 1, perTick: 1, tickMs: 60000 })
  const positions = [0, 1].map(x => ({ x, y: 0, z: 0 }))
  const pending = client.queryBlocks(positions)
  client.pump()
  assert.equal(client.inFlight, 1)
  client.destroy()
  assert.deepEqual((await pending).list.map(row => row.reason), ['destroyed', 'destroyed'])
  await assert.rejects(client.queryBlocks(positions), /已结束/)
})
