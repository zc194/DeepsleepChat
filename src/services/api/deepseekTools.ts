import type { ServerToolKind, ServerToolUseBlock, ServerToolBlock } from './types.js'

/** Chat Completions 的调用在流中先通知开始，最后一帧才含带签名的完整结果。 */
export type DeepSeekCall = {
  id: string
  type: ServerToolUseBlock['name']
  kind: ServerToolKind
  action:
    | { type: 'search'; queries: string[] }
    | { type: 'open_page' | 'read_link'; url: string }
    | { type: 'find_in_page'; url: string; pattern: string }
  status?: 'completed' | 'failed'
  page?: { url: string; title: string | null; published_at: string | null }
  signature?: string
  sources?: {
    url: string
    title: string
    snippet: string | null
    site_icon: string | null
    site_name: string | null
    published_at: string | null
  }[]
}

export const toolStart = (call: DeepSeekCall): ServerToolUseBlock => {
  const action = call.action
  const input: ServerToolUseBlock['input'] = action.type === 'search'
    ? { action: 'search', queries: action.queries }
    : action.type === 'find_in_page'
      ? { action: 'find_in_page', url: action.url, pattern: action.pattern }
      : { action: action.type, url: action.url }
  return {
    type: 'server_tool_use',
    id: call.id,
    name: call.type,
    input,
    kind: call.kind,
    caller: { type: 'direct' },
  }
}

export const toolResult = (call: DeepSeekCall): ServerToolBlock => {
  if (call.kind === 'read_link' || (call.kind === 'deep_search' && call.action.type !== 'search')) {
    const page = call.page
    return {
      type: 'web_fetch_tool_result',
      kind: call.kind,
      tool_use_id: call.id,
      signature: call.signature,
      content: page && call.status === 'completed' ? {
        type: 'web_fetch_result',
        url: page.url,
        published_at: page.published_at,
        content: {
          type: 'document',
          title: page.title,
          source: { type: 'text', media_type: 'text/plain', data: '' },
        },
      } : { type: 'web_fetch_tool_result_error', error_code: 'unavailable' },
    }
  }
  return {
    type: 'web_search_tool_result',
    kind: call.kind,
    tool_use_id: call.id,
    content: call.status === 'failed'
      ? [{ type: 'web_search_tool_result_error', error_code: 'unavailable' }]
      : (call.sources ?? []).map((source) => ({
          type: 'web_search_result' as const,
          url: source.url,
          title: source.title,
          snippet: source.snippet ?? '',
          site_icon: source.site_icon,
          site_name: source.site_name,
          page_age: source.published_at,
          encrypted_content: '',
        })),
  }
}
