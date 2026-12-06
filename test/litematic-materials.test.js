const test = require('node:test')
const assert = require('node:assert/strict')
const { gzipSync } = require('node:zlib')
const nbt = require('prismarine-nbt')
const { parseLitematicData } = require('../scripts/litematic-materials')

test('负向区域的门可以跨区配对，孤立半扇门列为待核对，双层台阶按两块备料', async () => {
  const pos = (x, y, z) => nbt.comp({ x: nbt.int(x), y: nbt.int(y), z: nbt.int(z) })
  const state = (name, properties) => ({ Name: nbt.string('minecraft:' + name), Properties: nbt.comp(
    Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, nbt.string(v)]))
  ) })
  const region = (position, size, palette, packed) => nbt.comp({ Position: position, Size: size,
    BlockStatePalette: nbt.list(nbt.comp(palette)), BlockStates: nbt.longArray([[0, packed]]) })
  const lower = state('oak_door', { half: 'lower' })
  const upper = state('oak_door', { half: 'upper' })
  const tree = nbt.comp({ Regions: nbt.comp({
    bottom: region(pos(11, 64, 0), pos(-2, 1, 1), [lower, state('stone_slab', { type: 'double' })], 4),
    top: region(pos(10, 66, 0), pos(1, -2, 1), [upper], 0)
  }) })
  const result = await parseLitematicData(gzipSync(nbt.writeUncompressed(tree)), { version: '1.21.11' })
  assert.equal(result.totalBlocks, 4)
  assert.deepEqual(result.materials.map(x => [x.itemId, x.amount]), [['minecraft:stone_slab', 2], ['minecraft:oak_door', 1]])
  assert.deepEqual(result.unavailable.map(x => [x.blockId, x.reason, x.amount]), [['minecraft:oak_door', 'incomplete_door', 1]])
})
