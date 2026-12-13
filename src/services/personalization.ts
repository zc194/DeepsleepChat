import type { CreateMessageRequest, MessageParam } from './api/types.js'
import { useSettings } from './settings.js'

/** system 只取保存的原文。记忆仅随本次请求发送，不写入会话或提醒快照。 */
export const buildChatPrompt = (
  messages: MessageParam[],
  allowMemory: boolean
): Pick<CreateMessageRequest, 'system' | 'messages'> => {
  const { customInstructions, memoryEnabled, memories, locale } = useSettings.getState()
  if (allowMemory && memoryEnabled && memories.length > 0) {
    const label = locale === 'en-US' ? 'Long-term memory' : '长期记忆'
    const content = JSON.stringify({ [label]: memories.map((item) => item.text) })
    messages = [{ role: 'user', content }, ...messages]
  }
  return {
    ...(customInstructions !== '' ? { system: customInstructions } : {}),
    messages,
  }
}
