import type { AssistantBlockParam, CreateMessageRequest, MessageParam } from './types.js'

export const DEEPSEEK_BETA_URL = 'https://api.deepseek.com/beta/chat/completions'

// 只在官方端点之间切换协议，绝不将自定义网关的密钥或对话重定向到别处。
export const isDeepSeekChatUrl = (url: string) =>
  /^https:\/\/api\.deepseek\.com\/(?:anthropic\/v1\/messages|(?:v1\/|beta\/)?chat\/completions)$/.test(url)

const textOf = (blocks: AssistantBlockParam[]) =>
  blocks.map((block) => block.type === 'text' ? block.text : '').join('')

/** 历史只保留已读链接和服务端原签名。当前回复使用过联网工具时，界面禁止续写。 */
const readLinkSteps = (blocks: AssistantBlockParam[]) => {
  const calls = blocks.flatMap((block) => {
    if (block.type !== 'web_fetch_tool_result' || block.kind !== 'read_link' ||
        block.content.type !== 'web_fetch_result' || !block.signature) {
      return []
    }
    const tool = blocks.find((item) => item.type === 'server_tool_use' && item.id === block.tool_use_id)
    const page = block.content
    const url = tool?.type === 'server_tool_use' && tool.input.action === 'read_link'
      ? tool.input.url : page.url
    return [{
      id: block.tool_use_id,
      type: 'deepseek_read_url',
      kind: 'read_link',
      action: { type: 'read_link', url },
      status: 'completed',
      signature: block.signature,
      page: { url: page.url, title: page.content.title, published_at: page.published_at },
    }]
  })
  return calls.length ? [{
    index: 0,
    reasoning_content: '',
    calls: calls.map((call, index) => ({ ...call, index })),
  }] : undefined
}

// Chat Completions 原生支持 latest_reminder 以及 Files API 的 file_id。
const toHistoryMessage = (message: MessageParam) => {
  if (message.role === 'latest_reminder') {
    return message
  }
  if (message.role === 'user') {
    return {
      role: message.role,
      content: typeof message.content === 'string' ? message.content : message.content.map((block) =>
        block.type === 'text' ? block : { type: 'file', file_id: block.source.file_id }
      ),
    }
  }
  return {
    role: message.role,
    content: textOf(message.content),
    server_tool_calls: readLinkSteps(message.content),
  }
}

/**
 * 末条 assistant 是用户已有的断点，优先级始终高于固定前缀。
 * seed 只供界面补回本次新填入的开头。已有文本已在本地，服务端只返回增量。
 */
export const buildDeepSeekPrefix = (body: CreateMessageRequest, fixedPrefix: string) => {
  const tail = body.messages.at(-1)
  const existing = tail?.role === 'assistant' ? tail.content : undefined
  const seed = !existing && tail?.role === 'user' && body.thinking.type === 'enabled' &&
    fixedPrefix.trim() ? fixedPrefix : ''
  if (!existing && !seed) {
    return undefined
  }

  const answer = existing ? textOf(existing) : ''
  const hasAnswer = Boolean(answer.trim())
  const reasoning = existing
    ? existing.map((block) => block.type === 'thinking' ? block.thinking : '').join('')
    : seed
  if (!hasAnswer && !reasoning.trim()) {
    return undefined
  }
  const history = existing ? body.messages.slice(0, -1) : body.messages
  return {
    seed,
    hasAnswer,
    request: {
      messages: [
        ...(body.system ? [{ role: 'system', content: body.system }] : []),
        ...history.map(toHistoryMessage),
        {
          role: 'assistant',
          prefix: true,
          content: hasAnswer ? answer : '',
          ...(!hasAnswer ? { reasoning_content: reasoning } : {}),
        },
      ],
      thinking: { type: hasAnswer ? 'disabled' : 'enabled' },
      safety_check: body.safety_check,
      title: body.title,
      ...(body.tools.length ? { tools: body.tools.map(({ type }) => ({ type })) } : {}),
    },
  }
}
