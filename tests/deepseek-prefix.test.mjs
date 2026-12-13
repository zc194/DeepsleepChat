import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setImmediate } from 'node:timers/promises'
import { beforeEach, test } from 'node:test'

// Run the app's actual store, endpoint selection, serializer and SSE parser.
// Only the browser environment, IndexedDB and the remote server are replaced.
const src = new URL('../src/', import.meta.url).href
registerHooks({
  resolve(name, context, next) {
    if (context.parentURL?.startsWith(src) && name.startsWith('.') && name.endsWith('.js')) {
      const url = new URL(name.slice(0, -3) + '.ts', context.parentURL).href
      if (url === src + 'services/chat/db.ts') {
        const db = 'export const saveSession = async () => {}; export const loadFile = async () => null'
        return { url: 'data:text/javascript,' + encodeURIComponent(db), shortCircuit: true }
      }
      return { url, shortCircuit: true }
    }
    return next(name, context)
  },
})
globalThis.window = {}
globalThis.document = { visibilityState: 'hidden' }
globalThis.cancelAnimationFrame = () => {}
const storage = new Map()
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: key => storage.get(key) ?? null, setItem: (key, val) => storage.set(key, val) },
})
const settings = await import('../src/services/settings.ts')
const { useSettings, setThinkingPrefix, setThinkingPrefixEnabled } = settings
const { useChatStore, continueReply, editAssistantReply, regenerateReply, retryUpload, sendMessage } =
  await import('../src/services/chat/store.ts')
const { setDraftText } = await import('../src/services/chat/drafts.ts')
const { getVisibleMessages, appendBranch } = await import('../src/services/chat/branches.ts')
const { getReplyText, getReplyThinking, canContinueReply } = await import('../src/services/chat/reply.ts')
const { buildReplyView } = await import('../src/services/chat/view.ts')
const beta = 'https://api.deepseek.com/beta/chat/completions'
const normal = 'https://api.deepseek.com/anthropic/v1/messages'
const defaults = useSettings.getState()
const user = (id) => ({ id, role: 'user', files: [], content: '提问 ' + id, createdAt: 1 })
const ai = (thought, answer, id = 'a') => ({
  id, role: 'assistant', status: 'done', model: null, prefix: true, createdAt: 2,
  search: false, latestReminder: 'snap',
  blocks: [
    ...(thought ? [{ type: 'thinking', thinking: thought, signature: 'signed' }] : []),
    ...(answer ? [{ type: 'text', text: answer }] : []),
  ],
})
const initial = (messages = []) => {
  const session = appendBranch({
    id: 's', rootMessageId: null, title: '', createdAt: 1, updatedAt: 1, messages: [],
  }, null, messages)
  useChatStore.setState({ ready: true, sessionCache: { s: session }, activeId: 's', sessions: [session] })
}
const current = () => useChatStore.getState().sessionCache.s
const last = () => getVisibleMessages(current()).at(-1)
const finish = async () => {
  for (let i = 0; i < 100 && useChatStore.getState().streaming.s; i++) await setImmediate()
  assert.equal(useChatStore.getState().streaming.s, undefined)
  return last()
}
const delta = (fields, reason = null) => ({ choices: [{ delta: fields, finish_reason: reason }] })
const stream = (...chunks) => {
  const raw = chunks.map(c => 'data: ' + (typeof c === 'string' ? c : JSON.stringify(c)) + '\r\n\r\n').join('')
  const bytes = new TextEncoder().encode(raw)
  return new Response(new ReadableStream({
    start(controller) {
      // Split in the middle of SSE fields, CRLF and multi-byte characters.
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7))
      controller.close()
    },
  }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
}
const answerStream = () => stream(delta({ content: '续' }), delta({ content: '文' }, 'stop'), '[DONE]')
const thoughtStream = () => stream(delta({ reasoning_content: '沉思' }), delta({ reasoning_content: '）' }),
  delta({ content: '正文' }), { ...delta({ title: '标题' }, 'stop'),
    usage: { prompt_tokens: 20, prompt_cache_hit_tokens: 5, completion_tokens: 8 } }, '[DONE]')
const requests = []
let respond
beforeEach(() => {
  initial()
  useSettings.setState({ ...defaults, apiKey: 'test-only', memoryEnabled: false, locale: 'zh-CN' })
  requests.length = 0
  respond = answerStream
  globalThis.fetch = async (url, init) => {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    return respond()
  }
})

test('settings start off, preserve custom text, and restore the default for blank input', () => {
  assert.equal(defaults.thinkingPrefixEnabled, false)
  assert.equal(defaults.thinkingPrefix, '（')
  setThinkingPrefixEnabled(true)
  setThinkingPrefix('【场景】  ')
  assert.equal(storage.get('chat-demo:thinking-prefix-enabled'), 'true')
  assert.equal(storage.get('chat-demo:thinking-prefix'), '【场景】  ')
  setThinkingPrefix('    ')
  assert.equal(useSettings.getState().thinkingPrefix, '（')
})

for (const thinking of [false, true]) {
  test('edited answer uses exact Beta prefix even with Thinking = ' + thinking, async () => {
    initial([user('u'), ai('原思考', '旧正文')])
    useSettings.setState({ thinking, thinkingPrefixEnabled: true })
    assert.ok(editAssistantReply('s', 'a', '手改思考', '代码\n  '))
    const id = last().id
    assert.ok(continueReply('s', id))
    assert.equal(continueReply('s', id), false)
    const result = await finish()
    assert.equal(result.status, 'done')
    assert.equal(requests.length, 1)
    const { url, headers, body } = requests[0]
    assert.equal(url, beta)
    assert.equal(headers.Authorization, 'Bearer test-only')
    assert.equal(body.thinking.type, 'disabled')
    assert.equal(body.model, 'deepseek-flash')
    assert.deepEqual(body.messages.slice(1), [
      { role: 'latest_reminder', content: 'snap' },
      { role: 'user', content: '提问 u' },
      { role: 'assistant', content: '代码\n  ', prefix: true },
    ])
    assert.equal(result.id, id)
    assert.equal(getReplyText(result), '代码\n  续文')
    assert.equal(getReplyThinking(result), '手改思考')
    assert.equal(current().messages.length, 3)
    assert.equal(getReplyText(current().messages[1]), '旧正文')
    assert.ok(continueReply('s', id))
    await finish()
    assert.equal(requests[1].body.messages.at(-1).content, '代码\n  续文')
    assert.equal(getReplyText(last()), '代码\n  续文续文')
  })

  test('reasoning resumes verbatim with Thinking = ' + thinking, async () => {
    initial([user('u'), ai('（已有  ', '   ')])
    useSettings.setState({ thinking, thinkingPrefixEnabled: true, thinkingPrefix: '【' })
    respond = thoughtStream
    assert.ok(continueReply('s', 'a'))
    const result = await finish()
    assert.equal(requests[0].url, beta)
    assert.equal(requests[0].body.thinking.type, 'enabled')
    assert.deepEqual(requests[0].body.messages.at(-1), {
      role: 'assistant', content: '', reasoning_content: '（已有  ', prefix: true,
    })
    assert.equal(getReplyThinking(result), '（已有  沉思）')
    assert.equal(getReplyText(result), '正文')
    assert.equal(result.stopReason, 'end_turn')
  })
}

test('new, regenerated and empty replies seed the first thinking block once', async () => {
  useSettings.setState({ thinking: true, thinkingPrefixEnabled: true })
  respond = thoughtStream
  setDraftText('s', '你好')
  assert.ok(sendMessage('s'))
  const result = await finish()
  assert.equal(getReplyThinking(result), '（沉思）')
  assert.equal(getReplyText(result), '正文')
  assert.equal(current().title, '标题')
  assert.equal(result.usage.input_tokens, 15)
  assert.equal(requests[0].body.title.enabled, true)
  assert.deepEqual(requests[0].body.messages.at(-1), {
    role: 'assistant', content: '', reasoning_content: '（', prefix: true,
  })
  setThinkingPrefix('  【新】')
  regenerateReply('s', result.id)
  assert.equal(getReplyThinking(await finish()), '  【新】沉思）')
  assert.ok(editAssistantReply('s', last().id, '', ''))
  assert.ok(continueReply('s', last().id))
  assert.equal(getReplyThinking(await finish()), '  【新】沉思）')
  assert.equal(requests.length, 3)
  for (const req of requests) {
    assert.equal(req.url, beta)
    assert.equal(req.body.messages.filter(m => m.prefix).length, 1)
    assert.equal(req.body.messages.filter(m => m.role === 'assistant').length, 1)
  }
})

test('no fixed prefix when either switch is off, even with both fields blank', async () => {
  for (const [thinking, thinkingPrefixEnabled] of [[false, true], [true, false], [false, false]]) {
    initial([user('u'), ai('', '')])
    useSettings.setState({ thinking, thinkingPrefixEnabled })
    respond = () => stream({ type: 'message_stop' })
    assert.ok(continueReply('s', 'a'))
    await finish()
    assert.equal(requests.at(-1).url, normal)
    assert.equal(requests.at(-1).body.messages.at(-1).role, 'user')
    assert.equal(requests.at(-1).body.thinking.type, thinking ? 'enabled' : 'disabled')
    assert.equal(getReplyThinking(last()), '')
  }
})

test('custom endpoints never receive the fixed prefix or get redirected', async () => {
  useSettings.setState({ thinking: true, thinkingPrefixEnabled: true,
    apiProtocol: 'openai', apiBaseUrl: 'https://api.deepseek.com.example/v1' })
  setDraftText('s', 'hi')
  assert.ok(sendMessage('s'))
  await finish()
  assert.equal(requests[0].url, 'https://api.deepseek.com.example/v1/chat/completions')
  assert.equal(requests[0].body.messages.at(-1).role, 'user')
  assert.ok(continueReply('s', last().id))
  assert.equal((await finish()).error.kind, 'protocol')
  assert.equal(requests.length, 1)
})

test('historical continuation forks before later turns and keeps attachment IDs', async () => {
  const question = user('u')
  question.files = [{ id: 'f', isImage: true, serverId: 'file-api-i' },
    { id: 'doc', isImage: false, serverId: 'file-api-d' }]
  initial([question, ai('思考', '前文'), user('v'), ai('', '后文', 'b')])
  assert.ok(continueReply('s', 'a'))
  const result = await finish()
  assert.notEqual(result.id, 'a')
  assert.equal(getReplyText(result), '前文续文')
  assert.deepEqual(requests[0].body.messages.at(-2).content, [
    { type: 'file', file_id: 'file-api-i' }, { type: 'file', file_id: 'file-api-d' },
    { type: 'text', text: '提问 u' },
  ])
  assert.equal(current().messages.find(m => m.id === 'a').selectedChildId, 'v')
})

test('retrying an upload restores the same answer or thought prefix', async () => {
  for (const [thought, answer] of [['想', '答'], ['思考', '']]) {
    const before = { ...ai(thought, answer), status: 'error', error: { kind: 'upload' } }
    initial([user('u'), before])
    useSettings.setState({ thinkingPrefixEnabled: true })
    retryUpload('s', 'a')
    await finish()
    assert.equal(requests.at(-1).url, beta)
    const tail = requests.at(-1).body.messages.at(-1)
    assert.equal(tail.content, answer)
    assert.equal(tail.reasoning_content, answer ? undefined : thought)
    assert.equal(tail.prefix, true)
  }
})

test('a failed or interrupted request keeps previous text usable for another continuation', async () => {
  for (const failure of [
    () => stream(delta({ reasoning_content: 'unexpected' }), '[DONE]'),
    () => stream(delta({}, 'stop'), '[DONE]'),
    () => stream(delta({}, 'aborted'), '[DONE]'),
    () => stream({ error: { message: 'busy' }, choices: [] }),
    () => new Response('rejected', { status: 400 }),
    () => stream(delta({ content: '半段' })),
  ]) {
    initial([user('u'), ai('思考', '旧文')])
    respond = failure
    assert.ok(continueReply('s', 'a'))
    const result = await finish()
    assert.equal(result.status, 'error')
    assert.ok(canContinueReply(result))
    assert.equal(getReplyThinking(result), '思考')
    assert.ok(['旧文', '旧文半段'].includes(getReplyText(result)))
    respond = answerStream
    assert.ok(continueReply('s', 'a'))
    assert.equal(getReplyText(await finish()), getReplyText(result) + '续文')
  }
})

test('reasoning-only cutoff resumes from the accumulated thought with no extra bracket', async () => {
  useSettings.setState({ thinking: true, thinkingPrefixEnabled: true })
  setDraftText('s', '你好')
  respond = () => stream(delta({ reasoning_content: '想' }, 'length'), '[DONE]')
  assert.ok(sendMessage('s'))
  const cut = await finish()
  assert.equal(cut.stopReason, 'max_tokens')
  useSettings.setState({ thinking: false })
  respond = thoughtStream
  assert.ok(continueReply('s', cut.id))
  assert.equal(getReplyThinking(await finish()), '（想沉思）')
  assert.equal(requests[1].body.messages.at(-1).reasoning_content, '（想')
})

test('search, signed pages and title survive a fresh thinking prefix', async () => {
  useSettings.setState({ thinking: true, thinkingPrefixEnabled: true, search: true })
  const call = { id: 'r', type: 'deepseek_read_url', kind: 'read_link',
    action: { type: 'read_link', url: 'https://example.org' } }
  respond = () => stream(delta({ reasoning_content: '看' }),
    { choices: [{ server_tool_event: { type: 'call_started', call }, delta: {} }] },
    delta({ reasoning_content: '完）' }), delta({ content: '结果' }),
    delta({ title: '网页', server_tool_calls: [{ calls: [{ ...call, status: 'completed',
      page: { url: 'https://example.org', title: 'Example', published_at: null }, signature: 'sig' }] }] }, 'stop'),
    '[DONE]')
  setDraftText('s', '读链接')
  assert.ok(sendMessage('s'))
  const reply = await finish()
  assert.equal(requests[0].body.safety_check.level, 'high')
  assert.equal(requests[0].body.tools.length, 2)
  assert.equal(getReplyThinking(reply), '（看完）')
  assert.equal(buildReplyView(reply, false).answer.text, '结果')
  assert.equal(canContinueReply(reply), false)
  respond = thoughtStream
  setDraftText('s', '后续')
  assert.ok(sendMessage('s'))
  await finish()
  const past = requests[1].body.messages.find(m => m.role === 'assistant' && !m.prefix)
  assert.equal(past.server_tool_calls[0].calls[0].signature, 'sig')
  assert.equal(past.reasoning_content, undefined)
})

test('content_filter keeps the built-in refusal behavior', async () => {
  useSettings.setState({ thinking: true, thinkingPrefixEnabled: true })
  setDraftText('s', 'hello')
  respond = () => stream(delta({ reasoning_content: 'x' }), delta({}, 'content_filter'), '[DONE]')
  sendMessage('s')
  const result = await finish()
  assert.equal(result.stopReason, 'refusal')
  assert.deepEqual(result.blocks, [])
  assert.equal(canContinueReply(result), false)
})

test('a web source without a snippet still renders with its title and URL', async () => {
  useSettings.setState({ thinking: true, thinkingPrefixEnabled: true, search: true })
  const call = { id: 'q', type: 'deepseek_web_search', kind: 'search',
    action: { type: 'search', queries: ['example'] } }
  const source = { title: 'Example', url: 'https://example.org', snippet: null,
    site_icon: null, site_name: null, published_at: null }
  respond = () => stream(delta({ reasoning_content: '查找）' }),
    { choices: [{ server_tool_event: { type: 'call_started', call }, delta: {} }] },
    delta({ content: '结果' }),
    delta({
      server_tool_calls: [{ calls: [{ ...call, status: 'completed', sources: [source] }] }],
      annotations: [{ type: 'url_citation', url_citation: { title: source.title, url: source.url } }],
    }, 'stop'), '[DONE]')
  setDraftText('s', '查找资料')
  assert.ok(sendMessage('s'))
  const result = await finish()
  assert.equal(result.status, 'done')
  const view = buildReplyView(result, false)
  assert.equal(view.answer.text, '结果')
  assert.equal(view.searchResults[0].title, source.title)
  assert.equal(view.searchResults[0].url, source.url)
  assert.equal(result.blocks.find(b => b.type === 'web_search_tool_result').content[0].snippet, '')
})
