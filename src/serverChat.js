// Mineflayer emits messagestr for vanilla chat, whispers and plugin messages.
// Treat only complete, single-line envelopes as commands. Scanning for a name
// anywhere in the text would let a player quote somebody else's command.
const PRIVATE_BRACKET = /^(?:\[私聊\]\s*)?\[([A-Za-z0-9_]{1,16})\s*(?:->|[➥➦➤➜→>])\s*([A-Za-z0-9_]{1,16}|我|你)\]\s*(.+)$/u
const PRIVATE_WHISPER = /^([A-Za-z0-9_]{1,16})\s+(?:whispers(?: to you)?|悄悄地对你说)(?:[:：]\s*|\s+)(.+)$/i
const PUBLIC_LINE = /^(?:(?:\[[^\]]{1,32}\]|『[^』]{1,32}』)\s*)?(?:<([A-Za-z0-9_]{1,16})>|([A-Za-z0-9_]{1,16})\s*[:：>»])\s*([!！].*)$/u
const TPA_REQUEST = /^([A-Za-z0-9_]{1,16})\s+(?:has requested to teleport to you|请求传送到你的位置|请求传送到你身边|想传送到你身边)[.。]?$/i

function parseChat (text, botName, senderName) {
  const bracket = PRIVATE_BRACKET.exec(text)
  if (bracket) {
    const [, username, recipient, body] = bracket
    if (recipient.toLowerCase() !== botName.toLowerCase() && !/^(?:me|我|你)$/i.test(recipient)) return null
    return { username, body, channel: 'private' }
  }
  const whisper = PRIVATE_WHISPER.exec(text)
  if (whisper) return { username: whisper[1], body: whisper[2], channel: 'private' }
  const line = PUBLIC_LINE.exec(text)
  if (line) return { username: line[1] || line[2], body: line[3], channel: 'public' }
  if (senderName && /^[!！]/.test(text)) return { username: senderName, body: text, channel: 'public' }
  return null
}

module.exports = { parseChat, TPA_REQUEST }
