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
