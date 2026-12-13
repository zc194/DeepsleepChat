import type {
  AssistantBlockParam,
  FileBlockParam,
  MessageParam,
  MessageStreamEvent,
  OutputBlockStart,
  TextBlockParam,
} from '../api/types.js'
import type {
  AssistantMessage,
  FileAttachment,
  Message,
  ReplyBlock,
  ReplyStatus,
  UserMessage,
} from './types.js'

/**
 * 文件按 Files API 的 file_id（附件的 serverId）引用：图片用 image 块，其余用 document 块。
 * 发送前 streamReply 会先补齐 serverId；仍为 null 的是本地没有原件的附件，不进入请求。
 */
const toFileBlocks = (files: FileAttachment[]): FileBlockParam[] =>
  files.flatMap(({ serverId, isImage }) =>
    serverId
      ? [
          {
            type: isImage ? 'image' : 'document',
            source: { type: 'file', file_id: serverId },
          },
        ]
      : []
  )

const toReplyBlock = (block: OutputBlockStart, now: number): ReplyBlock | null => {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text, citations: block.citations ?? [] }
    case 'thinking':
      return {
        type: 'thinking',
        thinking: block.thinking,
        signature: block.signature,
        startedAt: now,
      }
    case 'server_tool_use':
    case 'web_search_tool_result':
    case 'web_fetch_tool_result':
      return block
    default:
      return null
  }
}

const updateBlock = (
  reply: AssistantMessage,
  index: number,
  update: (block: ReplyBlock) => ReplyBlock
): AssistantMessage => {
  const block = reply.blocks[index]
  if (!block) {
    return reply
  }
  const blocks = [...reply.blocks]
  blocks[index] = update(block)
  return { ...reply, blocks }
}

/**
 * 把一个流式事件合并进回复：只追加可识别的内容块，用本次请求的临时索引映射处理增量。
 * 跳过的块不占位；续写直接追加到已有内容之后，message_delta 更新结束原因与累计用量。
 */
export const applyEvent = (
  reply: AssistantMessage,
  event: MessageStreamEvent,
  now: number,
  blockIndexes: Map<number, number>
): AssistantMessage => {
  const next: AssistantMessage =
    reply.status === 'streaming' ? reply : { ...reply, status: 'streaming' }
  switch (event.type) {
    case 'message_start':
      return { ...next, usage: event.message.usage ?? next.usage }
    case 'content_block_start': {
      blockIndexes.delete(event.index)
      const block = toReplyBlock(event.content_block, now)
      if (!block) {
        // 客户端工具内容不保存；未完成的工具往返也不能作为续写前缀。
        return event.content_block.type === 'tool_use' ? { ...next, prefix: false } : next
      }
      blockIndexes.set(event.index, next.blocks.length)
      return { ...next, blocks: [...next.blocks, block] }
    }
    case 'content_block_delta': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      const { delta } = event
      return updateBlock(next, index, (block) => {
        if (block.type === 'text' && delta.type === 'text_delta') {
          return { ...block, text: block.text + delta.text }
        }
        if (block.type === 'thinking' && delta.type === 'thinking_delta') {
          return { ...block, thinking: block.thinking + delta.thinking }
        }
        if (block.type === 'thinking' && delta.type === 'signature_delta') {
          return { ...block, signature: (block.signature ?? '') + delta.signature }
        }
        if (block.type === 'text' && delta.type === 'citations_delta') {
          return { ...block, citations: [...(block.citations ?? []), delta.citation] }
        }
        return block
      })
    }
    case 'content_block_stop': {
      const index = blockIndexes.get(event.index)
      if (index === undefined) {
        return next
      }
      blockIndexes.delete(event.index)
      return updateBlock(next, index, (block) =>
        block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
          ? { ...block, endedAt: now }
          : block
      )
    }
    case 'message_delta':
      return {
        ...next,
        stopReason: event.delta.stop_reason,
        stopDetails: event.delta.stop_details,
        usage: event.usage ?? next.usage,
      }
    default:
      return next
  }
}

/**
 * 回复结束：未结束的思考块以当前时间收尾。
 * 安全拒绝（stop_reason: refusal）时已下发的思考与正文不能撤回，按协议要求由客户端丢弃，只保留工具块。
 */
export const settleReply = (
  reply: AssistantMessage,
  status: Extract<ReplyStatus, 'done' | 'stopped' | 'error'>,
  now: number,
  error?: AssistantMessage['error']
): AssistantMessage => ({
  ...reply,
  status,
  error,
  blocks: reply.blocks.flatMap((block): ReplyBlock[] => {
    if (reply.stopReason === 'refusal' && (block.type === 'thinking' || block.type === 'text')) {
      return []
    }
    return block.type === 'thinking' && block.startedAt !== undefined && block.endedAt === undefined
      ? [{ ...block, endedAt: now }]
      : [block]
  }),
})

/** 回复里所有文本块拼起来，用于复制与判断是否有回答 */
export const getReplyText = (reply: AssistantMessage) =>
  reply.blocks.map((block) => (block.type === 'text' ? block.text : '')).join('')

/** 思考与正文独立编辑；允许两者皆空。 */
export const getReplyThinking = (reply: AssistantMessage) =>
  reply.blocks.map((block) => (block.type === 'thinking' ? block.thinking : '')).join('')

/** amber.4 本机用错误键，导出的归档只保留本地化的模板。仅修复有原文的旧空续写。 */
export const recoverEmptyContinuation = (reply: AssistantMessage): AssistantMessage => {
  if (reply.status !== 'error' || reply.stopReason === 'refusal') {
    return reply
  }
  const last = reply.blocks.at(-1)
  const archived = !reply.error && last?.type === 'text' && last.isTemplate &&
    (last.text === '模型没有返回新内容。可以编辑末尾再继续生成。' ||
      last.text === 'The model returned no new text. Try editing the ending before continuing.')
  const local = reply.error?.kind === 'protocol' && String(reply.error.localMessage?.key) === 'prefixEmpty'
  if (!archived && !local) {
    return reply
  }
  const blocks = archived ? reply.blocks.slice(0, -1) : reply.blocks
  if (!blocks.some((block) =>
    (block.type === 'text' && !block.isTemplate && block.text.trim()) ||
    (block.type === 'thinking' && block.thinking.trim())
  )) {
    return reply
  }
  return { ...reply, blocks, status: 'done', error: undefined }
}

export const canEditReply = (reply: AssistantMessage): boolean =>
  (reply.status === 'done' || reply.status === 'stopped' ||
    (reply.status === 'error' && Boolean(getReplyText(reply).trim() || getReplyThinking(reply).trim()))) &&
  reply.stopReason !== 'refusal' &&
  reply.stopReason !== 'tool_use' &&
  !reply.blocks.some((block) => block.type === 'image' || (block.type === 'text' && block.isTemplate))

export const canContinueReply = (reply: AssistantMessage): boolean =>
  canEditReply(reply) &&
  !reply.blocks.some((block) =>
    block.type === 'server_tool_use' ||
    block.type === 'web_search_tool_result' ||
    block.type === 'web_fetch_tool_result'
  )

export type ContinuationMode = 'fresh-thinking' | 'fresh-answer' | 'thinking' | 'answer'

/** 正文优先；仅有思考则强制继续思考；两者为空才读取当前开关。 */
export const getContinuationMode = (reply: AssistantMessage, thinking: boolean): ContinuationMode =>
  getReplyText(reply).trim().length > 0
    ? 'answer'
    : getReplyThinking(reply).trim().length > 0
      ? 'thinking'
      : thinking ? 'fresh-thinking' : 'fresh-answer'

/**
 * 已结束或停止且有回答文本的回复才放进上下文；被安全拒绝的轮次不回传。
 * 服务端模板提示不进入上下文。
 */
const isUsableReply = (message: Message): message is AssistantMessage =>
  message.role === 'assistant' &&
  (message.status === 'done' || message.status === 'stopped') &&
  message.stopReason !== 'refusal' &&
  !message.blocks.some((block) => block.type === 'text' && block.isTemplate) &&
  getReplyText(message) !== ''

/** 有文件或额外图片时用内容块数组：先文件后文本，文件按 Files API 的 file_id 引用 */
const toUserParam = (
  { content, files }: UserMessage,
  extraBlocks: FileBlockParam[] = []
): MessageParam => {
  const blocks = [...toFileBlocks(files), ...extraBlocks]
  return blocks.length === 0
    ? { role: 'user', content }
    : {
        role: 'user',
        content: [...blocks, ...(content ? [{ type: 'text' as const, text: content }] : [])],
      }
}

/**
 * 转换历史消息。历史思考及其签名不回传。
 * - 文本块去掉 citations（服务端忽略）。相邻文本直接拼接，被思考或工具隔开的文本用空行连接；
 *   省略历史思考后仍保留其前后正文的空行；
 * - 工具调用和结果只保留 kind 为 read_link 的块，其他历史工具块不回传；
 * - 阅读链接结果原样回传，保留 signature：服务端解密后将页面拼回该轮提问末尾；
 */
const toAssistantParam = (
  { blocks }: AssistantMessage
): Extract<MessageParam, { role: 'assistant' }> => {
  const content: AssistantBlockParam[] = []
  // 成功阅读的网页靠签名恢复正文；缺少有效签名时，调用与结果都不回传。
  const unsignedReadLinks = new Set(
    blocks.flatMap((block) =>
      block.type === 'web_fetch_tool_result' &&
      block.kind === 'read_link' &&
      block.content.type === 'web_fetch_result' &&
      !block.signature?.trim()
        ? [block.tool_use_id]
        : []
    )
  )
  /** 正在拼接的文本块；遇到任何非文本块（含不回传的思考块）就结束 */
  let text: TextBlockParam | null = null
  for (const block of blocks) {
    if (block.type === 'text') {
      if (text) {
        text.text += block.text
      } else {
        const previous = content.at(-1)
        text = {
          type: 'text',
          text: `${previous?.type === 'text' ? '\n\n' : ''}${block.text}`,
        }
        content.push(text)
      }
      continue
    }
    text = null
    if (
      block.type === 'server_tool_use' &&
      block.kind === 'read_link' &&
      !unsignedReadLinks.has(block.id)
    ) {
      const { type, id, name, input, kind } = block
      content.push({ type, id, name, input, kind })
    } else if (
      block.type === 'web_fetch_tool_result' &&
      block.kind === 'read_link' &&
      !unsignedReadLinks.has(block.tool_use_id)
    ) {
      content.push(block)
    }
  }
  return {
    role: 'assistant',
    content: content.filter((block) => block.type !== 'text' || block.text !== ''),
  }
}

/** 单条删除后可能出现相邻同角色消息。合并其请求上下文，不修改本地树。 */
const mergeUsers = (a: UserMessage, b: UserMessage): UserMessage => ({
  ...a,
  content: [a.content, b.content].filter(Boolean).join('\n\n'),
  files: [...new Map([...a.files, ...b.files].map((file) => [file.id, file])).values()],
})

const getContextParts = (history: Message[]) => {
  const rounds: [UserMessage, AssistantMessage][] = []
  let pending: UserMessage | undefined
  let previousUsable = false
  for (const item of history) {
    if (item.role === 'user') {
      pending = pending ? mergeUsers(pending, item) : item
      previousUsable = false
    } else if (isUsableReply(item)) {
      if (pending) {
        rounds.push([pending, item])
        pending = undefined
        previousUsable = true
      } else if (previousUsable && rounds.length) {
        const last = rounds[rounds.length - 1]
        last[1] = { ...last[1], blocks: [...last[1].blocks, { type: 'text', text: '\n\n' }, ...item.blocks] }
      }
    } else {
      // 保持原有规则：拒答、错误、无正文的轮次不回传。
      pending = undefined
      previousUsable = false
    }
  }
  return { rounds, pending }
}

export const getContextRounds = (history: Message[]): [UserMessage, AssistantMessage][] =>
  getContextParts(history).rounds

export const getContextUsers = (history: Message[]): UserMessage[] => {
  const { rounds, pending } = getContextParts(history)
  return [...rounds.map(([user]) => user), ...(pending ? [pending] : [])]
}

/**
 * 把会话转成请求的 messages：只保留「提问 + 有回答的回复」成对的轮次，最后接上本轮提问。
 * 失败或没有回答的轮次不进上下文。续写时末尾再带上本轮 assistant。
 */
export const toRequestMessages = (
  history: Message[],
  question: UserMessage,
  prefix?: AssistantMessage,
  thinking = prefix?.thinking ?? false,
  latestReminder?: string,
  generatedImages: FileBlockParam[] = []
): MessageParam[] => {
  const messages: MessageParam[] = []
  let previousReminder: string | undefined
  const appendReminder = (reminder: string | undefined) => {
    // 仅在当前分支首次出现或内容变化时插入快照；缺少快照的消息保持原有内容。
    if (reminder && reminder !== previousReminder) {
      messages.push({ role: 'latest_reminder', content: reminder })
      previousReminder = reminder
    }
  }
  const { rounds, pending } = getContextParts(history)
  for (const [user, reply] of rounds) {
    // 历史提问没有文字、附件也都没有 serverId 时，提问为空，连同回答一起省略。
    if (!user.content && toFileBlocks(user.files).length === 0) {
      continue
    }
    appendReminder(reply.latestReminder)
    messages.push(toUserParam(user), toAssistantParam(reply))
  }
  appendReminder(latestReminder)
  messages.push(toUserParam(pending ? mergeUsers(pending, question) : question, generatedImages))
  if (prefix?.prefix) {
    // 仅用 trim 判断落点，实际请求逐字保留缩进、空格和换行。旧思考留在界面。
    const text = getReplyText(prefix)
    if (text.trim()) {
      messages.push({ role: 'assistant', content: [{ type: 'text', text }] })
    } else if (thinking && getReplyThinking(prefix).trim()) {
      const content = prefix.blocks.flatMap((block): AssistantBlockParam[] =>
        block.type === 'thinking' && block.thinking
          ? [{ type: 'thinking', thinking: block.thinking, signature: block.signature ?? '' }]
          : []
      )
      messages.push({ role: 'assistant', content })
    }
  }
  return messages
}

/** 思考用时（秒），至少 1 秒 */
export const getThinkingSeconds = (startedAt: number, endedAt: number) =>
  Math.max(1, Math.round((endedAt - startedAt) / 1000))
