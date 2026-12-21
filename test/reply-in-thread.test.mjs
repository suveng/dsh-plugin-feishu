import test from 'node:test'
import assert from 'node:assert/strict'
import { FeishuApi } from '../lib/feishu-api.js'

/**
 * 话题内回复：replyTo 非空时必须走 reply 接口 + reply_in_thread，
 * 否则消息会落到群主信息流、新开一条话题（上游 0.7.2 的行为）。
 *
 * 判定依据是「飞书 create 接口的 thread_id 参数会被静默忽略」——实测 code=0 但消息不在话题里，
 * 所以这层不能靠返回值判断，只能靠请求形状（path + body）断言。
 */

/** 造一个只记录请求、不发网络的 FeishuApi 替身 */
function makeApi() {
  const calls = []
  const api = Object.create(FeishuApi.prototype)
  api.request = async (method, path, body) => {
    calls.push({ method, path, body })
    return { data: { message_id: 'om_fake_' + calls.length } }
  }
  return { api, calls }
}

test('sendCard 带 replyTo：走 reply 接口，body 带 reply_in_thread', async () => {
  const { api, calls } = makeApi()
  const messageId = await api.sendCard('oc_chat', 'card_1', 'om_root_msg')

  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.equal(call.method, 'POST')
  assert.match(call.path, /\/open-apis\/im\/v1\/messages\/om_root_msg\/reply$/)
  assert.equal(call.body.reply_in_thread, true)
  assert.equal(call.body.msg_type, 'interactive')
  // reply 接口不该再传 receive_id（目标由 path 里的 message_id 决定）
  assert.equal(call.body.receive_id, undefined)
  assert.equal(messageId, 'om_fake_1')
})

test('sendCard 不带 replyTo：保持上游行为，走 create 接口', async () => {
  const { api, calls } = makeApi()
  await api.sendCard('oc_chat', 'card_1')

  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.match(call.path, /receive_id_type=chat_id/)
  assert.equal(call.body.receive_id, 'oc_chat')
  assert.equal(call.body.msg_type, 'interactive')
  // 普通群消息不该带 thread 相关字段
  assert.equal(call.body.reply_in_thread, undefined)
  assert.equal(call.body.thread_id, undefined)
})

test('sendText 带 replyTo：走 reply 接口且 reply_in_thread=true', async () => {
  const { api, calls } = makeApi()
  await api.sendText('oc_chat', 'hi', 'om_root_msg')

  const call = calls[0]
  assert.match(call.path, /\/messages\/om_root_msg\/reply$/)
  assert.equal(call.body.reply_in_thread, true)
  assert.equal(call.body.msg_type, 'text')
  assert.deepEqual(JSON.parse(call.body.content), { text: 'hi' })
})

test('sendText 不带 replyTo：保持上游行为', async () => {
  const { api, calls } = makeApi()
  await api.sendText('oc_chat', 'hi')

  const call = calls[0]
  assert.match(call.path, /receive_id_type=chat_id/)
  assert.equal(call.body.receive_id, 'oc_chat')
  assert.equal(call.body.reply_in_thread, undefined)
})

test('replyTo 会被 URL 编码（防注入特殊字符）', async () => {
  const { api, calls } = makeApi()
  await api.sendCard('oc_chat', 'card_1', 'om_a/b?c')

  // 斜杠与问号必须被编码，否则 path 会被改写
  assert.match(calls[0].path, /om_a%2Fb%3Fc/)
})

// ---- 门控：只有话题里的消息才走 reply + reply_in_thread（PR #5 审阅意见）----
import { FeishuBridge } from '../lib/bridge.js'
import { normalizeEvent } from '../lib/inbound.js'

function fakeBridgeWithTurn(turn) {
  const bridge = Object.create(FeishuBridge.prototype)
  bridge.turns = new Map([[turn.key, turn]])
  bridge.cards = new Map()
  bridge.liveCards = new Set()
  bridge.config = {
    streamIntervalMs: 700,
    maxReplyChars: 8000,
    progressMode: 'off',
    replyBodyMode: 'final',
    showReasoning: false,
  }
  bridge.log = { debug() {}, info() {}, warn() {}, error() {} }
  bridge.trace = () => {}
  bridge.api = {}
  return bridge
}

test('bridge.newCard：话题里的消息带上 replyTo（卡片落回原话题）', () => {
  const bridge = fakeBridgeWithTurn({
    key: 'oc_chat:omt_1', chatId: 'oc_chat', threadId: 'omt_1', messageId: 'om_in_topic', title: '标题',
  })
  const card = bridge.newCard('oc_chat:omt_1')
  assert.equal(card.replyTo, 'om_in_topic')
})

test('bridge.newCard：普通群 / 单聊（无 threadId）replyTo 为空，保持 create 路径', () => {
  const plainGroup = fakeBridgeWithTurn({
    key: 'oc_plain', chatId: 'oc_plain', threadId: '', messageId: 'om_plain', title: '标题',
  })
  assert.equal(plainGroup.newCard('oc_plain').replyTo, '')

  const p2p = fakeBridgeWithTurn({
    key: 'oc_p2p', chatId: 'oc_p2p', threadId: '', messageId: 'om_p2p', title: '标题',
  })
  assert.equal(p2p.newCard('oc_p2p').replyTo, '')
})

test('normalizeEvent：unsupported 事件也带 threadId / messageId（提示能落回原话题）', () => {
  const ev = normalizeEvent({
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_1' } },
      message: {
        message_id: 'om_img', chat_id: 'oc_chat', chat_type: 'group',
        message_type: 'image', thread_id: 'omt_1', content: '{}',
      },
    },
  }, { botOpenId: 'ou_bot', requireMentionInGroup: false })
  assert.equal(ev.kind, 'ignore')
  assert.equal(ev.reason, 'unsupported-image')
  assert.equal(ev.messageId, 'om_img')
  assert.equal(ev.threadId, 'omt_1')
})
