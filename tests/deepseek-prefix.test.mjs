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
        const db = 'export const saveSession = async () => {}; export const loadFile = async () => null; export const loadSession = async () => globalThis.storedSession'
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
const { useSettings, setCustomInstructions, setMemoryEnabled, setThinkingPrefix, setThinkingPrefixEnabled } = settings
const { useChatStore, continueReply, editAssistantReply, editMessage, regenerateReply, retryUpload, selectSession, sendMessage } =
  await import('../src/services/chat/store.ts')
const { setDraftText } = await import('../src/services/chat/drafts.ts')
const { getVisibleMessages, appendBranch } = await import('../src/services/chat/branches.ts')
const { getReplyText, getReplyThinking, canContinueReply } = await import('../src/services/chat/reply.ts')
const { buildReplyView } = await import('../src/services/chat/view.ts')
const { describeReply } = await import('../src/services/chat/describe.ts')
const { toLocalSession } = await import('../src/services/chat/history/toLocal.ts')
const { toSessionFile } = await import('../src/services/chat/history/toArchive.ts')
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
  useSettings.setState({ ...defaults, apiKey: 'test-only', locale: 'zh-CN' })
  requests.length = 0
  respond = answerStream
  globalThis.fetch = async (url, init) => {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    return respond(init)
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
    assert.deepEqual(body.messages, [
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
    () => stream(),
    () => stream('broken', '[DONE]'),
    () => stream(delta({}, 'length'), '[DONE]'),
    () => stream(delta({}, 'insufficient_system_resource'), '[DONE]'),
    () => new Response('invalid key', { status: 401 }),
    () => { throw new TypeError('offline') },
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
  assert.equal(requests[0].body.safety_check.level, 'low')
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

const rawPrompt = '   我是兔子🐇\n\t「你是谁？」\n\n  "原样"\\  \n'
const memory = { id: 'id-private', createdAt: 1, text: '只在开关开启时可见的旧记忆' }
const normalStream = () => stream(
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '已有回答' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } },
  { type: 'message_stop' },
)
const send = async (text) => {
  setDraftText('s', text)
  assert.ok(sendMessage('s'))
  const result = await finish()
  assert.equal(result.status, 'done')
  return result
}

const assertSearchRequest = ({ url, body }, endpoint, search) => {
  assert.equal(url, endpoint)
  assert.deepEqual(body.safety_check, { level: 'low' })
  assert.deepEqual((body.tools ?? []).map(tool => tool.type),
    search ? ['deepseek_read_url', 'deepseek_web_search'] : [])
}

for (const fixedPrefix of [false, true]) {
  test('the globe only toggles tools on ' + (fixedPrefix ? 'Beta' : 'Messages'), async () => {
    useSettings.setState({ thinking: true, thinkingPrefixEnabled: fixedPrefix })
    respond = fixedPrefix ? thoughtStream : normalStream
    const endpoint = fixedPrefix ? beta : normal
    for (const search of [false, true, false, true]) {
      initial()
      settings.setSearch(search)
      const answer = await send('如何使用 Gemini？')
      assertSearchRequest(requests.at(-1), endpoint, search)
      settings.setSearch(!search)
      regenerateReply('s', answer.id)
      assert.equal((await finish()).status, 'done')
      assertSearchRequest(requests.at(-1), endpoint, !search)
      settings.setSearch(search)
      assert.ok(editMessage('s', getVisibleMessages(current())[0].id, '请介绍一下 Gemini'))
      assert.equal((await finish()).status, 'done')
      assertSearchRequest(requests.at(-1), endpoint, search)
    }
    assert.equal(requests.length, 12)
  })
}

test('answer and thought continuations keep the original tools with default checks', async () => {
  for (const savedSearch of [true, false]) {
    for (const answer of ['已有回答', '']) {
      initial([user('u'), { ...ai('已有思考', answer), search: savedSearch }])
      settings.setSearch(!savedSearch)
      respond = answer ? answerStream : thoughtStream
      assert.ok(continueReply('s', 'a'))
      assert.equal((await finish()).status, 'done')
      assertSearchRequest(requests.at(-1), beta, savedSearch)
    }
  }
})

test('search still honors server refusals on both streaming protocols', async () => {
  settings.setSearch(true)
  for (const fixedPrefix of [false, true]) {
    initial()
    useSettings.setState({ thinking: true, thinkingPrefixEnabled: fixedPrefix })
    respond = fixedPrefix
      ? () => stream(delta({ content: 'partial' }), delta({}, 'content_filter'), '[DONE]')
      : () => stream(
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'partial' } },
        { type: 'message_delta', delta: { stop_reason: 'refusal', stop_sequence: null } },
        { type: 'message_stop' },
      )
    const result = await send('测试')
    assertSearchRequest(requests.at(-1), fixedPrefix ? beta : normal, true)
    assert.equal(result.stopReason, 'refusal')
    assert.deepEqual(result.blocks, [])
    assert.ok(describeReply(result))
  }
})

test('real saved system text is exact on normal requests, edits, regeneration and continuation', async () => {
  assert.equal(defaults.memoryEnabled, false)
  useSettings.setState({ memories: [memory] })
  setCustomInstructions(rawPrompt)
  assert.equal(storage.get('chat-demo:custom-instructions'), rawPrompt)
  respond = normalStream
  await send('这是足够触发画像提取的一条新消息')
  assert.equal(requests.length, 1)
  assert.ok(editMessage('s', getVisibleMessages(current())[0].id, '编辑后重新发送的问题'))
  await finish()
  regenerateReply('s', last().id)
  await finish()
  respond = answerStream
  assert.ok(continueReply('s', last().id))
  await finish()
  assert.deepEqual(requests.map(r => r.url), [normal, normal, normal, beta])
  for (const { url, body } of requests) {
    assert.doesNotMatch(JSON.stringify(body), /长期记忆|用户画像|旧记忆|以下是用户|该助手为/)
    if (url === normal) {
      assert.equal(body.system, rawPrompt)
      assert.deepEqual(body.messages.map(m => m.role), ['latest_reminder', 'user'])
    } else {
      assert.deepEqual(body.messages.map(m => m.role), ['system', 'latest_reminder', 'user', 'assistant'])
      assert.equal(body.messages[0].content, rawPrompt)
    }
  }
  assert.deepEqual(useSettings.getState().memories, [memory])
})

test('empty system is absent, whitespace alone is preserved, on all three request formats', async () => {
  for (const system of ['', ' \t\n  ', rawPrompt]) {
    setCustomInstructions(system)
    for (const mode of ['messages', 'beta', 'openai']) {
      initial()
      useSettings.setState({
        thinkingPrefixEnabled: mode === 'beta', thinking: true,
        apiBaseUrl: mode === 'openai' ? 'https://example.org/v1' : '',
        apiProtocol: mode === 'openai' ? 'openai' : '',
      })
      respond = mode === 'messages' ? normalStream : thoughtStream
      await send('你好')
      const { url, body } = requests.at(-1)
      assert.equal(url, mode === 'messages' ? normal : mode === 'beta' ? beta : 'https://example.org/v1/chat/completions')
      assert.equal(Object.hasOwn(body, 'system'), mode === 'messages' && system !== '')
      assert.equal(body.system, mode === 'messages' && system ? system : undefined)
      assert.deepEqual(body.messages.filter(m => m.role === 'system'),
        mode !== 'messages' && system ? [{ role: 'system', content: system }] : [])
    }
  }
})

test('opted-in memory is separate, never persisted to history, and disappears immediately on switch-off', async () => {
  setCustomInstructions(rawPrompt)
  setMemoryEnabled(true)
  respond = normalStream
  await send('你好')
  assert.deepEqual(requests[0].body.messages.map(m => m.role), ['latest_reminder', 'user'])
  settings.setMemories([memory])
  await send('再见')
  const enabled = requests[1].body
  assert.equal(enabled.system, rawPrompt)
  assert.deepEqual(enabled.messages[0], { role: 'user', content: JSON.stringify({ 长期记忆: [memory.text] }) })
  assert.equal(enabled.messages.at(-1).content, '再见')
  assert.doesNotMatch(JSON.stringify(current()), /旧记忆/)
  setCustomInstructions('')
  respond = answerStream
  assert.ok(continueReply('s', last().id))
  await finish()
  assert.deepEqual(requests[2].body.messages[0], enabled.messages[0])
  assert.ok(!requests[2].body.messages.some(m => m.role === 'system'))
  setMemoryEnabled(false)
  useSettings.setState({ thinking: true, thinkingPrefixEnabled: true })
  respond = thoughtStream
  await send('关掉记忆之后再追问一次')
  assert.equal(requests.length, 4)
  assert.doesNotMatch(JSON.stringify(requests[3].body), /长期记忆|用户画像|旧记忆|id-private/)
  assert.deepEqual(useSettings.getState().memories, [memory])
  assert.equal(storage.get('chat-demo:memory-enabled'), 'false')
})

test('four normal empty continuations keep the original answer and the next turn still sees it', async () => {
  const before = { ...ai('思考', '原文\n  '), prefix: false, thinking: true,
    stopReason: 'end_turn', usage: { input_tokens: 10, output_tokens: 6 } }
  initial([{ ...user('u'), content: '这个问题长度足够触发学习' }, before])
  setMemoryEnabled(true)
  const original = last()
  for (const empty of [
    () => stream(delta({}, 'stop'), '[DONE]'),
    () => stream(delta({ content: '', reasoning_content: null }, 'stop')),
    () => stream(delta({ content: null }), '[DONE]'),
    () => stream('[DONE]'),
  ]) {
    respond = empty
    assert.ok(continueReply('s', 'a'))
    const result = await finish()
    assert.deepEqual(result, original)
    assert.equal(describeReply(result), null)
    assert.ok(canContinueReply(result))
    assert.equal(current().messages.length, 2)
  }
  assert.equal(requests.length, 4)
  setMemoryEnabled(false)
  respond = normalStream
  await send('下一轮')
  assert.deepEqual(requests[4].body.messages.find(m => m.role === 'assistant').content,
    [{ type: 'text', text: '原文\n  ' }])
})

test('empty reasoning continuation preserves the thought and a historical no-op restores the selected branch', async () => {
  respond = () => stream(delta({}, 'stop'), '[DONE]')
  initial([user('u'), { ...ai('思考中', ''), status: 'stopped' }])
  const previous = last()
  assert.ok(continueReply('s', 'a'))
  assert.deepEqual(await finish(), previous)
  initial([user('u'), ai('', '原回答'), user('v'), ai('', '后续回复', 'b')])
  const original = current().messages
  assert.ok(continueReply('s', 'a'))
  assert.equal((await finish()).id, 'b')
  assert.deepEqual(current().messages, original)
})

test('a new fixed-prefix request cannot silently succeed with no response, and refusals stay distinct', async () => {
  useSettings.setState({ thinking: true, thinkingPrefixEnabled: true })
  respond = () => stream(delta({}, 'stop'), '[DONE]')
  setDraftText('s', '新问题')
  assert.ok(sendMessage('s'))
  assert.equal((await finish()).status, 'error')
  initial([user('u'), ai('思考', '原回答')])
  respond = () => stream(delta({}, 'content_filter'), '[DONE]')
  assert.ok(continueReply('s', 'a'))
  assert.equal((await finish()).stopReason, 'refusal')
})

test('old local and imported empty notices are repaired without touching genuine errors or identical prose', async () => {
  const notice = '模型没有返回新内容。可以编辑末尾再继续生成。'
  const legacy = { ...ai('思考', '兔子'), status: 'error',
    error: { kind: 'protocol', message: notice, localMessage: { key: 'prefixEmpty' } } }
  const failed = { ...ai('', '正文', 'b'), status: 'error', error: { kind: 'network', message: 'offline' } }
  initial([user('u'), legacy, user('v'), failed, user('w'), ai('', notice, 'c')])
  const local = current()
  const archive = toSessionFile(local, () => null)
  for (const session of [local, toLocalSession(archive).session]) {
    globalThis.storedSession = session
    useChatStore.setState({ sessionCache: {}, activeId: null })
    selectSession('s')
    await setImmediate()
    const path = getVisibleMessages(current())
    assert.equal(describeReply(path[1]), null)
    assert.equal(path[1].status, 'done')
    assert.equal(getReplyText(path[1]), '兔子')
    assert.ok(canContinueReply(path[1]))
    assert.equal(path[3].status, 'error')
    assert.ok(describeReply(path[3]))
    assert.equal(getReplyText(path[5]), notice)
  }
  delete globalThis.storedSession
})

test('turning memory off cancels a pending extraction and rejects a late response even after re-enabling', async () => {
  const { learnFromTurn } = await import('../src/services/memory.ts')
  let signal
  let release
  respond = (init) => {
    signal = init.signal
    return new Promise(resolve => { release = resolve })
  }
  setMemoryEnabled(true)
  const learning = learnFromTurn('我是一名物理学专业的学生', '你好')
  assert.equal(requests.length, 1)
  assert.equal(signal.aborted, false)
  setMemoryEnabled(false)
  assert.equal(signal.aborted, true)
  setMemoryEnabled(true)
  release(Response.json({ content: [{ type: 'text', text: '["用户学习物理"]' }] }))
  await learning
  assert.deepEqual(useSettings.getState().memories, [])
})
