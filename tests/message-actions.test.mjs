import test from 'node:test'
import assert from 'node:assert/strict'
import { appendBranch, deleteMessageNode, getVisibleMessages } from '../src/services/chat/branches.ts'
import { getContinuationMode, canContinueReply, toRequestMessages } from '../src/services/chat/reply.ts'
const user = (id, content = id) => ({ id, role: 'user', content, files: [], createdAt: 1 })
const ai = (id, reasoning = '', answer = id) => ({
  id, role: 'assistant', model: null, createdAt: 1, status: 'done', prefix: true, stopReason: 'end_turn',
  blocks: [...(reasoning ? [{ type: 'thinking', thinking: reasoning }] : []),
    ...(answer ? [{ type: 'text', text: answer }] : [])],
})
const empty = { id: 's', title: '', createdAt: 1, updatedAt: 1, messages: [], rootMessageId: null }
const ids = (s) => getVisibleMessages(s).map((m) => m.id)
test('continuation mode follows content rather than toggle', () => {
  for (const toggle of [false, true]) {
    assert.equal(getContinuationMode(ai('a', 'r', 'b'), toggle), 'answer')
    assert.equal(getContinuationMode(ai('a', '', 'b'), toggle), 'answer')
    assert.equal(getContinuationMode(ai('a', 'r', ''), toggle), 'thinking')
    assert.equal(getContinuationMode(ai('a', '', ''), toggle), toggle ? 'fresh-thinking' : 'fresh-answer')
  }
  assert.equal(canContinueReply(ai('a', '', '')), true)
  assert.equal(canContinueReply({ ...ai('a'), stopReason: 'refusal' }), false)
})
test('delete exactly one node and preserve downstream branches', () => {
  const s = appendBranch(empty, null, [user('u1'), ai('a1'), user('u2'), ai('a2')])
  const forked = appendBranch(s, 'u1', [ai('a3'), user('u3')])
  const deleted = deleteMessageNode(forked, 'a3')
  assert.deepEqual(ids(deleted), ['u1', 'u3'])
  assert.equal(deleted.messages.length, forked.messages.length - 1)
  assert.equal(deleted.messages.find((m) => m.id === 'a1').selectedChildId, 'u2')
  assert.equal(deleted.messages.find((m) => m.id === 'u3').parentId, 'u1')
  assert.deepEqual(ids(deleteMessageNode(s, 'u1')), ['a1', 'u2', 'a2'])
  assert.deepEqual(ids(deleteMessageNode(s, 'a2')), ['u1', 'a1', 'u2'])
})
test('context preserves adjacent users and trailing prompts after delete', () => {
  const s = appendBranch(empty, null, [user('u1'), ai('a1'), user('u2'), ai('a2')])
  const history = getVisibleMessages(deleteMessageNode(s, 'a1'))
  const req = toRequestMessages(history, user('next'))
  assert.equal(req[0].content, 'u1\n\nu2')
  assert.equal(req[1].content[0].text, 'a2')
  assert.equal(toRequestMessages([user('u1')], user('next'))[0].content, 'u1\n\nnext')
})
test('answer continuation excludes old thinking; thought continuation retains exact text', () => {
  const a = ai('a', 'r', 'b')
  assert.deepEqual(toRequestMessages([], user('u'), a, false).at(-1).content, [{ type: 'text', text: 'b' }])
  assert.equal(toRequestMessages([], user('u'), ai('a', 'r', ''), true).at(-1).content[0].thinking, 'r')
})
