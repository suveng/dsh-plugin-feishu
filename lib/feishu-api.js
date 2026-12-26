import { setTimeout as delay } from 'node:timers/promises'

/** 飞书开放平台返回的业务错误（HTTP 200 也可能是错误，看 body.code）。 */
export class FeishuApiError extends Error {
  constructor(message, detail) {
    super(message)
    this.name = 'FeishuApiError'
    const info = detail || {}
    this.code = info.code
    this.status = info.status
    this.path = info.path
  }
}

const TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal'
/** 触发该错误码说明 token 失效，清缓存重取一次即可 */
const TOKEN_INVALID_CODE = 99991663
const MAX_ATTEMPTS = 3

/**
 * 飞书 REST API 的最小封装：只包含本插件用到的能力。
 * 全部走 fetch，不依赖 SDK 的 Client，便于单测注入 fetchImpl。
 */
export class FeishuApi {
  constructor(options) {
    const settings = options || {}
    this.appId = settings.appId
    this.appSecret = settings.appSecret
    this.domain = settings.domain || 'https://open.feishu.cn'
    this.log = settings.log
    this.fetch = settings.fetchImpl || globalThis.fetch
    this.tokenValue = ''
    this.tokenExpiresAt = 0
  }

  /** 获取（并缓存）tenant_access_token；提前 60 秒过期，避免边界上用到失效 token。 */
  async token(force) {
    if (!force && this.tokenValue && Date.now() < this.tokenExpiresAt) return this.tokenValue
    const payload = await this.request('POST', TOKEN_PATH, {
      app_id: this.appId,
      app_secret: this.appSecret,
    })
    if (!payload.tenant_access_token) {
      throw new FeishuApiError('获取 tenant_access_token 失败：响应缺少 tenant_access_token', { code: payload.code })
    }
    this.tokenValue = payload.tenant_access_token
    const expireSeconds = Number(payload.expire) || 7200
    this.tokenExpiresAt = Date.now() + Math.max(60, expireSeconds - 60) * 1000
    return this.tokenValue
  }

  /** 机器人自身信息，主要为了拿 open_id 判断群里是否 @ 了自己。 */
  async botInfo() {
    const payload = await this.request('GET', '/open-apis/bot/v3/info')
    return payload.bot || {}
  }

  /** 创建一张 CardKit 卡片实体，返回 card_id。 */
  async createCard(card) {
    const payload = await this.request('POST', '/open-apis/cardkit/v1/cards', {
      type: 'card_json',
      data: JSON.stringify(card),
    })
    const cardId = payload.data && payload.data.card_id
    if (!cardId) throw new FeishuApiError('创建卡片失败：响应缺少 card_id', { code: payload.code })
    return cardId
  }

  /** 把卡片实体作为一条消息发到会话里，返回 message_id。 */
  async sendCard(chatId, cardId, replyTo) {
    const content = JSON.stringify({ type: 'card', data: { card_id: cardId } })
    if (replyTo) {
      // 群话题内要回复到原话题，必须用 reply 接口 + reply_in_thread。
      // create 接口的 thread_id 参数会被飞书静默忽略（返回 code=0 但消息仍落群主信息流）。
      const payload = await this.request(
        'POST',
        '/open-apis/im/v1/messages/' + encodeURIComponent(replyTo) + '/reply',
        { msg_type: 'interactive', content, reply_in_thread: true },
      )
      return (payload.data && payload.data.message_id) || ''
    }
    const payload = await this.request('POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', {
      receive_id: chatId,
      msg_type: 'interactive',
      content,
    })
    return (payload.data && payload.data.message_id) || ''
  }

  /** 流式更新正文元件（element_id = content）。sequence 必须单调递增。 */
  async putCardContent(cardId, content, sequence) {
    const path = '/open-apis/cardkit/v1/cards/' + cardId + '/elements/content/content'
    await this.request('PUT', path, {
      content,
      sequence,
      uuid: 'c_' + cardId + '_' + sequence,
    })
  }

  /**
   * 更新顶部存活状态行（element_id = status）。
   * 运行期心跳每 15 秒写一次这里：正文可以一动不动，状态行必须一直在走。
   */
  async putCardStatus(cardId, content, sequence) {
    const path = '/open-apis/cardkit/v1/cards/' + cardId + '/elements/status/content'
    await this.request('PUT', path, {
      content,
      sequence,
      uuid: 'st_' + cardId + '_' + sequence,
    })
  }

  /** 流式更新执行过程元件（element_id = progress）。 */
  async putProgress(cardId, content, sequence) {
    const path = '/open-apis/cardkit/v1/cards/' + cardId + '/elements/progress/content'
    await this.request('PUT', path, { content, sequence, uuid: 'p_' + cardId + '_' + sequence })
  }

  /**
   * 更新执行过程折叠面板的标题（进行中显示「正在执行 X」，结束显示「已完成 N 步」）。
   * partial_element 必须是 JSON 字符串：传对象时飞书报参数错误。
   */
  async putProgressPanel(cardId, title, sequence, expanded) {
    const partial = { header: { title: { tag: 'plain_text', content: title } } }
    if (typeof expanded === 'boolean') partial.expanded = expanded
    const path = '/open-apis/cardkit/v1/cards/' + cardId + '/elements/progress_panel'
    await this.request('PATCH', path, {
      partial_element: JSON.stringify(partial),
      sequence,
      uuid: 'pp_' + cardId + '_' + sequence,
    })
  }

  /** 关闭流式模式并写入摘要（卡片列表里显示的一行）。 */
  async closeStreaming(cardId, sequence, summary) {
    const path = '/open-apis/cardkit/v1/cards/' + cardId + '/settings'
    await this.request('PATCH', path, {
      settings: JSON.stringify({
        config: {
          streaming_mode: false,
          summary: { content: summary },
        },
      }),
      sequence,
      uuid: 's_' + cardId + '_' + sequence,
    })
  }

  /** 全量更新整张卡片（终态：改 header 颜色 + 正文 + 备注）。 */
  async updateCard(cardId, card, sequence) {
    const path = '/open-apis/cardkit/v1/cards/' + cardId
    await this.request('PUT', path, {
      card: { type: 'card_json', data: JSON.stringify(card) },
      sequence,
      uuid: 'u_' + cardId + '_' + sequence,
    })
  }

  /** 发送纯文本消息（命令回复、错误提示、卡片不可用时的兜底）。replyTo 语义同 sendCard。 */
  async sendText(chatId, text, replyTo) {
    const content = JSON.stringify({ text })
    if (replyTo) {
      const payload = await this.request(
        'POST',
        '/open-apis/im/v1/messages/' + encodeURIComponent(replyTo) + '/reply',
        { msg_type: 'text', content, reply_in_thread: true },
      )
      return (payload.data && payload.data.message_id) || ''
    }
    const payload = await this.request('POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', {
      receive_id: chatId,
      msg_type: 'text',
      content,
    })
    return (payload.data && payload.data.message_id) || ''
  }

  /**
   * 发一张交互卡片消息（选择题卡片）。
   * 与卡片实体的区别：这里直接把卡片 JSON 作为消息内容发出，
   * 按钮走 card.action.trigger 回调，不需要 card_id，也不参与流式更新。
   */
  async sendInteractive(chatId, card) {
    const payload = await this.request('POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', {
      receive_id: chatId,
      msg_type: 'interactive',
      content: JSON.stringify(card),
    })
    return (payload.data && payload.data.message_id) || ''
  }

  /**
   * 原地更新一张交互卡片消息（选择题答完后的四态刷新）。
   * PATCH 的是消息本身，不是 CardKit 卡片实体；body 只带新的卡片 content。
   */
  async patchCardMessage(messageId, card) {
    const path = '/open-apis/im/v1/messages/' + encodeURIComponent(messageId)
    await this.request('PATCH', path, { content: JSON.stringify(card) })
  }

  /**
   * 读一条历史消息（引用回复要展开被引用的内容）。
   * im/v1/messages/{id} 返回的是条目形态：msg_type + body.content，交给 inbound 统一解析。
   */
  async getMessage(messageId) {
    const path = '/open-apis/im/v1/messages/' + encodeURIComponent(messageId)
    const payload = await this.request('GET', path)
    const items = payload.data && payload.data.items
    return Array.isArray(items) && items.length > 0 ? items[0] : undefined
  }

  /** 给消息挂一个表情回应，返回 reaction_id（稍后撤销要用）。 */
  async addReaction(messageId, emojiType) {
    const path = '/open-apis/im/v1/messages/' + encodeURIComponent(messageId) + '/reactions'
    const payload = await this.request('POST', path, { reaction_type: { emoji_type: emojiType } })
    return (payload.data && payload.data.reaction_id) || ''
  }

  /** 撤销自己挂的表情回应。 */
  async deleteReaction(messageId, reactionId) {
    const path = '/open-apis/im/v1/messages/' + encodeURIComponent(messageId)
      + '/reactions/' + encodeURIComponent(reactionId)
    await this.request('DELETE', path)
  }

  /**
   * 查用户名（需要通讯录权限 contact:user.base:readonly）。
   * 没权限或查不到时返回空串，由调用方降级成只显示 open_id 尾号。
   */
  async userName(openId) {
    const path = '/open-apis/contact/v3/users/' + encodeURIComponent(openId) + '?user_id_type=open_id'
    const payload = await this.request('GET', path)
    const user = payload.data && payload.data.user
    return user && typeof user.name === 'string' ? user.name : ''
  }

  /** 查审批定义（拿表单控件：多行文本 / 单行文本）。 */
  async getApprovalDefinition(approvalCode) {
    const path = '/open-apis/approval/v4/approvals/' + encodeURIComponent(approvalCode)
    const payload = await this.request('GET', path)
    return payload.data || payload
  }

  /** 创建审批实例，返回实例号（调用方立即返回，不在这里轮询）。 */
  async createApprovalInstance(input) {
    const payload = await this.request('POST', '/open-apis/approval/v4/instances', {
      approval_code: input.approvalCode,
      open_id: input.openId,
      form: input.form,
      uuid: input.uuid,
    })
    return payload.data || payload
  }

  /** 查一次审批实例状态；查不到由调用方按 PENDING 处理。 */
  async getApprovalInstance(instanceCode) {
    const path = '/open-apis/approval/v4/instances/' + encodeURIComponent(instanceCode)
    const payload = await this.request('GET', path)
    return payload.data || payload
  }

  /**
   * 下载消息里的资源（图片 / 文件 / 语音 / 视频）。
   *
   * GET /open-apis/im/v1/messages/{message_id}/resources/{file_key}?type=image|file
   * 成功时响应体是文件字节；失败时是 JSON 错误体。权限与收消息相同（im:message 任一读权限即可）；
   * 不带 Range 时接口只支持 100 MB 以内，这里再按调用方给的 maxBytes 提前拒绝。
   *
   * @param {string} messageId
   * @param {string} fileKey
   * @param {'image'|'file'} type
   * @param {{ maxBytes?: number, attempt?: number }} [options]
   * @returns {Promise<{ data: Uint8Array, contentType: string, fileName: string }>}
   */
  async downloadResource(messageId, fileKey, type, options) {
    const settings = options || {}
    const round = settings.attempt || 0
    const path = '/open-apis/im/v1/messages/' + encodeURIComponent(messageId)
      + '/resources/' + encodeURIComponent(fileKey) + '?type=' + encodeURIComponent(type)
    let response
    try {
      response = await this.fetch(this.domain + path, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + (await this.token()) },
      })
    } catch (error) {
      if (round + 1 < MAX_ATTEMPTS) {
        await delay(300 * (round + 1))
        return this.downloadResource(messageId, fileKey, type, { ...settings, attempt: round + 1 })
      }
      throw new FeishuApiError('下载资源失败：' + describeError(error), { path })
    }

    const contentType = String((response.headers && response.headers.get('content-type')) || '')
    if (!response.ok || contentType.includes('application/json')) {
      const text = await response.text()
      let payload = {}
      try {
        payload = text ? JSON.parse(text) : {}
      } catch {
        payload = {}
      }
      if (payload.code === TOKEN_INVALID_CODE && round + 1 < MAX_ATTEMPTS) {
        this.tokenValue = ''
        this.tokenExpiresAt = 0
        return this.downloadResource(messageId, fileKey, type, { ...settings, attempt: round + 1 })
      }
      if (response.status >= 500 && round + 1 < MAX_ATTEMPTS) {
        await delay(300 * (round + 1))
        return this.downloadResource(messageId, fileKey, type, { ...settings, attempt: round + 1 })
      }
      throw new FeishuApiError(payload.msg || 'HTTP ' + response.status, { code: payload.code, status: response.status, path })
    }

    const declared = Number(response.headers.get('content-length')) || 0
    if (settings.maxBytes && declared > settings.maxBytes) {
      throw new FeishuApiError('资源超过大小上限（' + declared + ' 字节）', { path })
    }
    const data = new Uint8Array(await response.arrayBuffer())
    if (settings.maxBytes && data.byteLength > settings.maxBytes) {
      throw new FeishuApiError('资源超过大小上限（' + data.byteLength + ' 字节）', { path })
    }
    return { data, contentType, fileName: fileNameFromDisposition(response.headers.get('content-disposition')) }
  }

  /**
   * 统一请求入口：自动带 token、JSON 解析、错误归一化、5xx/网络错误重试。
   * 注意：飞书业务错误（code != 0）不重试 —— 重试也不会变好，只浪费配额。
   */
  async request(method, path, body, attempt) {
    const round = attempt || 0
    const headers = { 'Content-Type': 'application/json; charset=utf-8' }
    if (path !== TOKEN_PATH) {
      headers.Authorization = 'Bearer ' + (await this.token())
    }

    let response
    try {
      response = await this.fetch(this.domain + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch (error) {
      if (round + 1 < MAX_ATTEMPTS) {
        await delay(300 * (round + 1))
        return this.request(method, path, body, round + 1)
      }
      throw new FeishuApiError('网络请求失败：' + describeError(error), { path })
    }

    const text = await response.text()
    let payload = {}
    try {
      payload = text ? JSON.parse(text) : {}
    } catch {
      payload = { raw: text.slice(0, 200) }
    }

    if (response.status >= 500 && round + 1 < MAX_ATTEMPTS) {
      await delay(300 * (round + 1))
      return this.request(method, path, body, round + 1)
    }

    if (payload.code === TOKEN_INVALID_CODE && round + 1 < MAX_ATTEMPTS) {
      this.log.debug('tenant_access_token 失效，清缓存重试', { path })
      this.tokenValue = ''
      this.tokenExpiresAt = 0
      return this.request(method, path, body, round + 1)
    }

    if (!response.ok || (payload.code !== undefined && payload.code !== 0)) {
      throw new FeishuApiError(payload.msg || 'HTTP ' + response.status, {
        code: payload.code,
        status: response.status,
        path,
      })
    }

    return payload
  }
}

function describeError(error) {
  if (!error) return 'unknown'
  if (error.message) return error.message
  return String(error)
}

/**
 * 从 Content-Disposition 取文件名：优先 RFC 5987 的 filename*，其次普通 filename。
 * @param {string|null|undefined} header
 * @returns {string}
 */
export function fileNameFromDisposition(header) {
  const value = String(header || '')
  const extended = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(value)
  if (extended) {
    try {
      return decodeURIComponent(extended[1].trim().replace(/^"|"$/g, ''))
    } catch {
      // 编码不合法：退回普通 filename
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(value)
  return plain ? plain[1].trim() : ''
}
