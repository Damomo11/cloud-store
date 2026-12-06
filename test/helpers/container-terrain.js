const Vec3 = require('vec3')

function barrelOnFloor (target) {
  return pos => {
    const position = new Vec3(pos.x, pos.y, pos.z).floored()
    const name = position.x === target.x && position.y === target.y && position.z === target.z
      ? 'barrel' : (position.y === target.y - 1 ? 'stone' : 'air')
    return { name, position, boundingBox: name === 'air' ? 'empty' : 'block',
      shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]] }
  }
}
module.exports = { barrelOnFloor }
