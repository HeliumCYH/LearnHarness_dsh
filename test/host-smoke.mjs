/**
 * Host smoke test: boots the plugin against a fake Cordis context, with no
 * model, no browser, and no DSH installation. Exercises the tool contracts,
 * the async card cycle over the HTTP routes, topics, memory, graph and
 * practice. Every write goes to a throwaway directory.
 *
 *   node test/host-smoke.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cwd = await mkdtemp(join(tmpdir(), 'lh-smoke-'))
process.env.LEARNHARNESS_SMOKE = '1'
process.env.DSH_HOME = join(cwd, 'dsh-home')

const { apply } = await import('../index.js')

let passed = 0
const check = (label, fn) => {
  try {
    fn()
    passed += 1
    console.log(`ok  ${label}`)
  } catch (error) {
    console.error(`FAIL ${label}`)
    throw error
  }
}
const checkAsync = async (label, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`ok  ${label}`)
  } catch (error) {
    console.error(`FAIL ${label}`)
    throw error
  }
}

const tools = new Map()
const routes = new Map()
const queue = []
const woken = []
let flushed = 0
const fakeAgent = {
  session: { id: 'session-smoke' },
  followup: message => { woken.push(message) },
}
const ctx = {
  tools: { register: definition => tools.set(definition.name, definition) },
  skills: { register: () => () => {} },
  workingDirectory: { ensure: async () => cwd },
  userQuestions: {
    ask: async () => {
      const answers = queue.shift()
      if (answers === undefined) throw new Error('no queued answer')
      return { answers }
    },
  },
  get: name => name === 'connection'
    ? { fetch: { register: route => { routes.set(route.path, route); return async () => {} } } }
    : name === 'agents'
      ? { get: id => (id === 'session-smoke' ? fakeAgent : undefined) }
      : name === 'sessions'
        ? { flush: async () => { flushed += 1; return true } }
        : undefined,
}
apply(ctx, { mode: 'teach', language: 'en' })

const sessionId = 'session-smoke'
const exec = () => ({ agent: { id: sessionId }, callId: `call_${Math.random().toString(16).slice(2)}`, signal: new AbortController().signal })

const request = async (path, method, { body, query } = {}) => {
  const route = routes.get(path)
  assert.ok(route, `route ${path} registered`)
  assert.ok(route.methods.includes(method), `route ${path} accepts ${method}`)
  const url = `http://localhost${path}${query ? `?${query}` : ''}`
  const init = {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
  const response = await route.fetch(new Request(url, init))
  return { status: response.status, body: await response.text() }
}

check('registers the teaching tool set', () => {
  const names = [...tools.keys()].sort()
  assert.deepEqual(names, ['learn_answer', 'learn_check', 'learn_graph', 'learn_memory', 'learn_plan', 'learn_recall', 'learn_start', 'learn_status', 'learn_topics'])
})

const practiceTools = new Map()
apply({
  ...ctx,
  tools: { register: definition => practiceTools.set(definition.name, definition) },
}, { mode: 'practice', language: 'en' })

check('registers the practice tool set', () => {
  assert.deepEqual([...practiceTools.keys()].sort(), ['learn_conclude', 'learn_graph', 'learn_memory', 'learn_problem', 'learn_submit'])
})

check('registers three loopback routes', () => {
  assert.deepEqual([...routes.keys()].sort(), ['/api/learnharness/card', '/api/learnharness/state', '/api/learnharness/topics'])
})

await checkAsync('learn_start creates a topic and lists it', async () => {
  const started = await tools.get('learn_start').execute({ goal: 'understand the chain rule' }, exec())
  assert.equal(started.resumed, false)
  assert.match(started.slug, /^understand-the-chain-rule/)
  const listed = await tools.get('learn_topics').execute({}, exec())
  assert.equal(listed.topics.length, 1)
  assert.equal(listed.current, started.slug)
})

await checkAsync('a new plan is refused before any probe', async () => {
  const gateExec = { agent: { id: 'session-gate' }, callId: 'call_gate', signal: new AbortController().signal }
  await tools.get('learn_start').execute({ goal: 'gate check' }, gateExec)
  await assert.rejects(
    tools.get('learn_plan').execute({ nodes: [{ id: 'a', title: 'a' }], present: false }, gateExec),
    /probe before planning/,
  )
})

await checkAsync('two probe checks open the plan gate', async () => {
  queue.push([{ id: 'check', selected: ['x'] }])
  await tools.get('learn_check').execute({ question: 'probe one?', options: [{ label: 'x' }, { label: 'y' }], correct_answer: 'x', explanation: 'e' }, exec())
  queue.push([{ id: 'check', selected: ['y'] }])
  await tools.get('learn_check').execute({ question: 'probe two?', options: [{ label: 'x' }, { label: 'y' }], correct_answer: 'y', explanation: 'e' }, exec())
  const state = await tools.get('learn_status').execute({}, exec())
  assert.equal(state.phase, 'probe')
})

check('learn_plan rejects a cycle', async () => {
  await assert.rejects(
    tools.get('learn_plan').execute({ nodes: [{ id: 'a', title: 'a', requires: ['b'] }, { id: 'b', title: 'b', requires: ['a'] }] }, exec()),
    /cycle/,
  )
})

await checkAsync('learn_plan writes the plan and the topic snapshot', async () => {
  const planned = await tools.get('learn_plan').execute({
    goal: 'understand the chain rule',
    nodes: [{ id: 'functions', title: 'functions' }, { id: 'chain-rule', title: 'chain rule', requires: ['functions'] }],
    present: false,
  }, exec())
  assert.equal(planned.phase, 'teach')
  assert.equal(planned.revision, 1)
  const index = JSON.parse(await readFile(join(cwd, 'learning', 'topics.json'), 'utf8'))
  const slugs = Object.keys(index.topics)
  const mainSlug = slugs.find(slug => slug.startsWith('understand-the-chain-rule'))
  assert.ok(mainSlug, `topic missing (got ${slugs.join(', ')})`)
  assert.equal(index.topics[mainSlug].revision, 1)
})

await checkAsync('async card: pose returns before any answer', async () => {
  const posed = await tools.get('learn_check').execute({
    question: 'which is the derivative?',
    options: [{ label: '6cos(2x)' }, { label: '2cos(2x)' }],
    correct_answer: '6cos(2x)',
    explanation: 'secret-explanation-marker',
    node_id: 'chain-rule',
    type: 'check',
    ui: 'card',
    ask_confidence: true,
    ask_reasoning: true,
  }, exec())
  assert.equal(posed.posed, true)
  assert.equal(posed.options.length, 3)
})

await checkAsync('state route hides the answer key', async () => {
  const reply = await request('/api/learnharness/state', 'GET', { query: `session=${sessionId}` })
  const parsed = JSON.parse(reply.body)
  assert.ok(parsed.state.pending)
  assert.equal(parsed.state.pending.question, 'which is the derivative?')
  assert.equal(parsed.state.pending.correct, undefined)
  assert.equal(parsed.state.pending.explanation, undefined)
  assert.equal(reply.body.includes('secret-explanation-marker'), false)
})

await checkAsync('a second pose is refused while one is pending', async () => {
  await assert.rejects(
    tools.get('learn_check').execute({
      question: 'again', options: [{ label: 'a' }, { label: 'b' }], correct_answer: 'a', explanation: 'x',
      node_id: 'chain-rule', type: 'check', ui: 'card',
    }, exec()),
    /already pending/,
  )
})

await checkAsync('answer route grades and settles; duplicate is refused', async () => {
  const pending = JSON.parse((await request('/api/learnharness/state', 'GET', { query: `session=${sessionId}` })).body).state.pending
  const first = await request('/api/learnharness/card', 'POST', { body: { session: sessionId, callId: pending.callId, selected: '6cos(2x)', confidence: 80, thinking: 'chain rule' } })
  assert.equal(first.status, 200)
  assert.equal(JSON.parse(first.body).verdict, 'correct')
  const again = await request('/api/learnharness/card', 'POST', { body: { session: sessionId, callId: pending.callId, selected: '6cos(2x)' } })
  assert.equal(again.status, 404)
})

await checkAsync('answering wakes the tutor for the next turn', async () => {
  assert.ok(woken.length >= 1, 'an answer enqueues a followup message')
  const last = woken[woken.length - 1]
  assert.equal(last.role, 'user')
  assert.equal(last.source.kind, 'learnharness')
  assert.match(last.content[0].text, /继续/)
  assert.ok(flushed >= 1, 'the session is flushed so the message is durable')
})

await checkAsync('learn_status delivers the answer once', async () => {
  const status = await tools.get('learn_status').execute({}, exec())
  assert.equal(status.unread.length, 1)
  assert.equal(status.unread[0].verdict, 'correct')
  assert.equal(status.unread[0].confidence, 80)
  assert.equal(status.unread[0].thinking, 'chain rule')
  const second = await tools.get('learn_status').execute({}, exec())
  assert.equal(second.unread.length, 0)
})

await checkAsync('learn_answer settles a pending question from chat', async () => {
  await tools.get('learn_check').execute({
    question: 'pick one', options: [{ label: 'right' }, { label: 'wrong' }], correct_answer: 'right', explanation: 'right',
    node_id: 'chain-rule', type: 'check', ui: 'card',
  }, exec())
  const settled = await tools.get('learn_answer').execute({ selected: 'wrong', thinking: 'guessed', confidence: 10 }, exec())
  assert.equal(settled.verdict, 'wrong')
  assert.equal(settled.expected, 'right')
})

await checkAsync('the stock question card path still blocks and grades', async () => {
  queue.push([{ id: 'check', selected: ['right'] }])
  const graded = await tools.get('learn_check').execute({
    question: 'ask mode', options: [{ label: 'right' }, { label: 'wrong' }], correct_answer: 'right', explanation: 'right',
    node_id: 'chain-rule', type: 'check',
  }, exec())
  assert.equal(graded.verdict, 'correct')
})

await checkAsync('option order is stable per call id', async () => {
  const run = async callId => {
    const local = { agent: { id: sessionId }, callId, signal: new AbortController().signal }
    const posed = await tools.get('learn_check').execute({
      question: 'order', options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }], correct_answer: 'a', explanation: 'x',
      node_id: 'chain-rule', type: 'check', ui: 'card',
    }, local)
    await tools.get('learn_answer').execute({ selected: 'a' }, local)
    return posed.options.join('')
  }
  assert.equal(await run('same-call'), await run('same-call'))
})

await checkAsync('multi-select card grades the whole set', async () => {
  const posed = await tools.get('learn_check').execute({
    question: 'which are derivatives?',
    options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }],
    correct_answers: ['a', 'c'],
    explanation: 'a and c',
    node_id: 'chain-rule', type: 'check', ui: 'card',
  }, exec())
  assert.equal(posed.posed, true)
  const pending = JSON.parse((await request('/api/learnharness/state', 'GET', { query: `session=${sessionId}` })).body).state.pending
  assert.equal(pending.multi, true)
  const wrong = await request('/api/learnharness/card', 'POST', { body: { session: sessionId, callId: pending.callId, selectedList: ['a'] } })
  assert.equal(JSON.parse(wrong.body).verdict, 'wrong')

  await tools.get('learn_check').execute({
    question: 'which are derivatives, again?',
    options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }],
    correct_answers: ['a', 'c'],
    explanation: 'a and c',
    node_id: 'chain-rule', type: 'check', ui: 'card',
  }, exec())
  const next = JSON.parse((await request('/api/learnharness/state', 'GET', { query: `session=${sessionId}` })).body).state.pending
  const right = await request('/api/learnharness/card', 'POST', { body: { session: sessionId, callId: next.callId, selectedList: ['c', 'a'] } })
  assert.equal(JSON.parse(right.body).verdict, 'correct')
})

await checkAsync('a multi-select check is refused without the docked card', async () => {
  await assert.rejects(
    tools.get('learn_check').execute({
      question: 'blocked multi', options: [{ label: 'a' }, { label: 'b' }], correct_answers: ['a', 'b'], explanation: 'x',
      node_id: 'chain-rule', type: 'check',
    }, exec()),
    /needs ui: "card"/,
  )
})

await checkAsync('skipping settles the card as skipped, not as silence', async () => {
  await tools.get('learn_check').execute({
    question: 'skip me', options: [{ label: 'a' }, { label: 'b' }], correct_answer: 'a', explanation: 'x',
    node_id: 'chain-rule', type: 'check', ui: 'card',
  }, exec())
  const pending = JSON.parse((await request('/api/learnharness/state', 'GET', { query: `session=${sessionId}` })).body).state.pending
  const skipped = await request('/api/learnharness/card', 'POST', { body: { session: sessionId, callId: pending.callId, skipped: true } })
  assert.equal(JSON.parse(skipped.body).verdict, 'skipped')
  const after = JSON.parse((await request('/api/learnharness/state', 'GET', { query: `session=${sessionId}` })).body)
  assert.equal(after.state.pending, null)
})

await checkAsync('memory writes and reads per workspace', async () => {
  await tools.get('learn_memory').execute({ action: 'write', content: '# Memory\n\n- holds the chain rule' }, exec())
  const read = await tools.get('learn_memory').execute({ action: 'read' }, exec())
  assert.equal(read.empty, false)
  assert.match(read.content, /chain rule/)
})

await checkAsync('graph accepts propositions and chains', async () => {
  const added = await tools.get('learn_graph').execute({
    action: 'add',
    propositions: [{ name: 'derivative', statement: 'rate of change' }, { name: 'composition', statement: 'functions compose' }],
    chains: [{ premises: ['derivative', 'composition'], conclusion: 'derivative' }],
  }, exec())
  assert.equal(added.added_propositions.length, 2)
  const found = await tools.get('learn_graph').execute({ action: 'find', query: 'derivative' }, exec())
  assert.ok(found.lines.length >= 1)
})

await checkAsync('practice poses, submits and concludes', async () => {
  const problem = practiceTools.get('learn_problem')
  const practiceExec = () => ({ agent: { id: 'session-practice' }, callId: `call_${Math.random().toString(16).slice(2)}`, signal: new AbortController().signal })
  queue.push([{ id: 'problem', custom: 'first attempt' }])
  const posed = await problem.execute({ statement: 'Find dy/dx', committed_solution: '2x' }, practiceExec())
  queue.push([{ id: 'submission', custom: 'second attempt' }])
  const submitted = await practiceTools.get('learn_submit').execute({ problem_id: posed.problem_id }, practiceExec())
  assert.equal(submitted.attempt, 2)
  const concluded = await practiceTools.get('learn_conclude').execute({ problem_id: posed.problem_id, outcome: 'solved' }, practiceExec())
  assert.equal(concluded.outcome, 'solved')
  assert.equal(concluded.revealed_solution, '2x')
})

await checkAsync('topics route aggregates the workspace topics', async () => {
  const reply = await request('/api/learnharness/topics', 'GET')
  const parsed = JSON.parse(reply.body)
  assert.ok(parsed.topics.length >= 1)
  assert.ok(parsed.topics.some(topic => topic.slug.startsWith('understand-the-chain-rule')))
  const topic = parsed.topics.find(item => item.slug.startsWith('understand-the-chain-rule'))
  assert.equal(topic.session_id, sessionId, 'a topic carries the session it belongs to')
  assert.ok(Array.isArray(topic.history) && topic.history.length >= 1, 'topics carry the full answer history')
  assert.ok(topic.history.some(entry => entry.verdict === 'skipped'), 'a skip reaches the history')
  assert.ok(parsed.graphs && typeof parsed.graphs === 'object', 'topics carry the workspace graph')
  const graph = Object.values(parsed.graphs)[0]
  assert.equal(graph.total_propositions, 2)
  assert.equal(graph.chains.length, 1)
})

console.log(`\n${passed} checks passed`)
await rm(cwd, { recursive: true, force: true })
