/**
 * learnharness-dsh — the LearnHarness teaching loop as DSH tools.
 *
 * A thin Host plugin: the method lives in the two learning-harness skill
 * files, the mechanics live here. Tools ask the learner through the DSH question card
 * (`ctx.userQuestions`), grade multiple-choice checks in-process, and keep the
 * plan and knowledge graph as plain JSON under `<workspace>/learning/`.
 *
 * Adapted from LearnHarness (https://github.com/amosblomqvist/learnharness),
 * Copyright (C) LearnHarness contributors, AGPL-3.0-only. This file is part of
 * a derivative work and is licensed AGPL-3.0-only; see LICENSE and NOTICE.
 *
 * @module dsh-learnharness
 */

import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
let defineToolImpl = null
try {
  ({ defineTool: defineToolImpl } = await import('@deepseek-ai/dsh-tools'))
} catch {
  // Outside a DSH host (standalone smoke test): convert the small DSL locally.
  defineToolImpl = null
}

let createUserMessageImpl = null
try {
  ({ createUserMessage: createUserMessageImpl } = await import('@deepseek-ai/dsh-llm'))
} catch {
  createUserMessageImpl = null
}

/**
 * Models serialize tool arguments as JSON. A raw ASCII double quote inside
 * Chinese prose ends the string early and the provider rejects the whole
 * response (MALFORMED_RESPONSE), killing the turn before the tool runs.
 * Every description therefore repeats the quoting rule.
 */
const JSON_SAFETY = ' Quote words inside a string with 「」 rather than ASCII double quotes: the arguments must stay valid JSON.'

const SCALAR_KEYS = ['type', 'enum', 'const', 'description', 'title', 'default', 'minimum', 'maximum', 'minItems', 'maxItems']
const pickScalar = node => Object.fromEntries(SCALAR_KEYS.filter(key => node[key] !== undefined).map(key => [key, node[key]]))

/** Convert one parameter/output DSL node to JSON Schema (fallback path only). */
const dslToJsonSchema = node => {
  if (node === null || typeof node !== 'object') return {}
  if (node.type === 'json') return {}
  if (node.type === 'array') {
    return { ...pickScalar({ ...node, type: 'array' }), ...(node.items === undefined ? {} : { items: dslToJsonSchema(node.items) }) }
  }
  if (node.type === 'object') {
    const properties = {}
    const required = []
    for (const [key, value] of Object.entries(node.properties ?? {})) {
      if (value === null || typeof value !== 'object') continue
      const { required: isRequired, ...rest } = value
      if (isRequired === true) required.push(key)
      properties[key] = dslToJsonSchema(rest)
    }
    return {
      ...pickScalar({ ...node, type: 'object' }),
      properties,
      ...(required.length === 0 ? {} : { required }),
      additionalProperties: node.additionalProperties !== false,
    }
  }
  return pickScalar(node)
}

const fallbackDefineTool = (definition) => {
  const properties = {}
  const required = []
  for (const [key, value] of Object.entries(definition.parameters ?? {})) {
    if (value === null || typeof value !== 'object') continue
    const { required: isRequired, ...rest } = value
    if (isRequired === true) required.push(key)
    properties[key] = dslToJsonSchema(rest)
  }
  return {
    ...definition,
    parameters: { type: 'object', properties, ...(required.length === 0 ? {} : { required }), additionalProperties: false },
    output: {
      ...definition.output,
      schema: dslToJsonSchema(definition.output.schema),
    },
  }
}

const baseDefineTool = defineToolImpl ?? fallbackDefineTool
const defineLhTool = definition => baseDefineTool({
  ...definition,
  description: `${definition.description}${JSON_SAFETY}`,
})

/** Cordis plugin name. */
export const name = 'learnharness'

/** Host services this plugin consumes. */
export const inject = ['tools', 'userQuestions', 'workingDirectory', 'skills']

const MODES = new Set(['teach', 'practice', 'host'])
const NODE_ID = /^[a-z0-9][a-z0-9_-]*$/

/** The skill each preset loads; the body is read from this package at activation. */
const SKILLS = {
  teach: {
    name: 'learning-harness-teach',
    file: './skills/learning-harness-teach/SKILL.md',
    description: 'Teach to self-evident understanding: probe what the learner holds, plan the minimal dependency path, then teach one reasoning step at a time with a graded check after each step.',
    whenToUse: 'Load at the start of a teaching session, before the first reply.',
  },
  practice: {
    name: 'learning-harness-practice',
    file: './skills/learning-harness-practice/SKILL.md',
    description: 'Run a retrieval-practice session: pose problems whose target proposition is inactive, grade by the committed solution, nudge one rung at a time, and retest every miss in a fresh surface.',
    whenToUse: 'Load at the start of a practice session, before the first reply.',
  },
}

// ─── learner-facing strings ──────────────────────────────────────────────────

const STRINGS = {
  zh: {
    dontKnow: '我不知道',
    dontKnowHint: '诚实地表示这是空白，不要猜。',
    confidenceQuestion: '你对这个答案有多确定？',
    confidenceOptions: [
      ['0%', '完全没把握'],
      ['25%', '偏猜'],
      ['50%', '五五开'],
      ['75%', '比较确定'],
      ['100%', '非常确定'],
    ],
    reasoningQuestion: '用一两句话写下你刚才的推理。他在想什么，比选对更重要。',
    submitQuestion: '继续：写下你现在的尝试或答案。',
    planQuestion: '这份计划可以开始吗？',
    planApprove: '开始按这个计划教',
    planApproveDescription: '从最底层的基础开始，一次一个推理步骤。',
    planRevise: '先调整计划',
    planReviseDescription: '在下面写下哪里不对或想怎么改，我重写计划。',
  },
  en: {
    dontKnow: "I don't know",
    dontKnowHint: 'Signals a genuine gap instead of a guess.',
    confidenceQuestion: 'How confident are you in that answer?',
    confidenceOptions: [
      ['0%', 'No idea'],
      ['25%', 'Mostly guessing'],
      ['50%', 'Coin flip'],
      ['75%', 'Fairly sure'],
      ['100%', 'Certain'],
    ],
    reasoningQuestion: 'Write your reasoning in a sentence or two — how you got there matters more than the pick.',
    submitQuestion: 'Continue: write your current attempt or answer.',
    planQuestion: 'Is this plan ready to start?',
    planApprove: 'Start teaching this plan',
    planApproveDescription: 'Begin at the foundations, one reasoning step at a time.',
    planRevise: 'Adjust the plan first',
    planReviseDescription: 'Write what is wrong or what should change below; I will rewrite it.',
  },
}

// ─── card + status bridge ───────────────────────────────────────────────────
//
// The card is asynchronous. `learn_check` with `ui: "card"` writes a pending
// question and returns immediately; the client dock (client.js) polls the
// state route, POSTs the answer, and asks the conversation for a new turn; the
// model then calls `learn_status` to read the verdict. A tool call never hangs
// on a card, so typing, reloading, or disconnecting cannot strand it.
//
// The pause/resume shape is adapted from dsh-learnharness (tianweichao,
// AGPL-3.0); see NOTICE.

const CARD_PATH = '/api/learnharness/card'
const STATE_PATH = '/api/learnharness/state'
const TOPICS_PATH = '/api/learnharness/topics'
const PENDING_TTL_MS = 12 * 60 * 60 * 1000

/** session id -> learning root, recorded by every tool call in this process. */
const sessionRoots = new Map()
let cardRouteState = 'unknown'
/** Host context captured when the routes are registered; the answer route wakes the tutor through it. */
let cardRouteCtx = null

function seededOrder(seedText, length) {
  let seed = 2166136261
  for (let index = 0; index < seedText.length; index += 1) {
    seed ^= seedText.charCodeAt(index)
    seed = Math.imul(seed, 16777619) >>> 0
  }
  const order = Array.from({ length }, (_value, index) => index)
  for (let index = length - 1; index > 0; index -= 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const swap = seed % (index + 1)
    ;[order[index], order[swap]] = [order[swap], order[index]]
  }
  return order
}

/** Compare option labels as sets: order-insensitive, duplicates ignored. */
function sameSet(left, right) {
  const a = new Set(left)
  const b = new Set(right)
  if (a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

function pendingExpired(pending) {
  const created = Date.parse(pending?.createdAt ?? '')
  return Number.isFinite(created) && Date.now() - created > PENDING_TTL_MS
}

function pendingView(pending) {
  if (!pending || pendingExpired(pending)) return null
  const correctList = Array.isArray(pending.correctList) ? pending.correctList : []
  return {
    callId: pending.callId,
    question: pending.question,
    options: pending.options,
    askConfidence: pending.askConfidence === true,
    askReasoning: pending.askReasoning === true,
    multi: correctList.length > 1,
    canSkip: pending.allowSkip !== false,
    nodeId: pending.nodeId ?? null,
    questionType: pending.questionType ?? null,
  }
}

function stateView(state) {
  const unread = (state.inbox ?? []).filter(entry => entry.deliveredAt === null || entry.deliveredAt === undefined)
  return {
    phase: state.plan === null ? 'probe' : 'teach',
    goal: state.goal,
    current: state.current,
    revision: state.revision,
    pending: pendingView(state.pending),
    unread: unread.length,
  }
}

function recordInbox(state, entry) {
  const inbox = [...(state.inbox ?? []), entry]
  state.inbox = inbox.slice(-50)
}

/** Settle the pending question; returns the recorded entry plus its question. */
function settlePending(state, answer) {
  const pending = state.pending
  if (!pending) return null
  const selected = String(answer.selected ?? '').trim()
  const freeText = String(answer.text ?? '').trim()
  const correctList = Array.isArray(pending.correctList) && pending.correctList.length > 0
    ? pending.correctList
    : (typeof pending.correct === 'string' && pending.correct !== '' ? [pending.correct] : [])
  const picked = Array.isArray(answer.selectedList)
    ? answer.selectedList.map(label => String(label).trim()).filter(label => label !== '')
    : (selected !== '' ? [selected] : [])
  const dontKnow = answer.dont_know === true
    || picked.includes(pending.dontKnowLabel ?? '')
    || (typeof pending.dontKnowLabel === 'string' && pending.dontKnowLabel !== '' && selected === pending.dontKnowLabel)

  let verdict
  if (dontKnow) verdict = 'dont_know'
  else if (picked.length > 0) verdict = sameSet(picked, correctList) ? 'correct' : 'wrong'
  else if (freeText !== '') verdict = 'answer'
  else verdict = 'skipped'

  const entry = {
    callId: pending.callId,
    kind: 'check',
    question: pending.question,
    nodeId: pending.nodeId ?? null,
    questionType: pending.questionType ?? null,
    selected: picked.join(' | '),
    selectedList: picked,
    expected: correctList,
    text: freeText,
    confidence: Number.isFinite(answer.confidence) ? answer.confidence : undefined,
    thinking: typeof answer.thinking === 'string' ? answer.thinking : '',
    verdict,
    correct: verdict === 'correct',
    explanation: pending.explanation,
    answeredAt: now(),
    deliveredAt: answer.delivered === true ? now() : null,
  }
  recordInbox(state, entry)
  state.pending = null
  state.counts.checks += 1
  if (verdict === 'correct') state.counts.correct += 1
  if (verdict === 'wrong' || verdict === 'dont_know') state.counts.wrong += 1
  if (pending.nodeId) state.current = pending.nodeId
  state.updatedAt = now()
  return { entry, pending }
}

/** JSON response for one connection fetch route. */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function sessionFile(sessionId) {
  const root = sessionRoots.get(String(sessionId))
  if (root === undefined) return null
  return join(root, 'sessions', `${safeSegment(sessionId)}.json`)
}

/**
 * Wake the tutor for one more turn after the learner answers in the dock.
 *
 * The client cannot do this itself: `conversation.composer.dock` receives no
 * send callback, and writing into the composer behind the learner's cursor is
 * rude. The Host can, because the same Agent inbox that scheduled reminders use
 * is reachable here: enqueue a user message and flush the session, and the
 * driver opens the next turn. Failure is never fatal — the verdict is already
 * stored, and the learner can type「继续」.
 */
async function continueAfterAnswer(ctx, sessionId, entry) {
  const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
  const agent = agents?.get?.(sessionId)
  if (!agent || typeof agent.followup !== 'function') return false
  const text = entry.verdict === 'skipped'
    ? '这题跳过了，继续。'
    : entry.verdict === 'dont_know' ? '这题我不会，继续。' : '答完了，继续。'
  const message = createUserMessageImpl === null
    // Standalone (smoke test, Host without the LLM row): the same wire shape,
    // so the Agent inbox accepts it either way.
    ? { role: 'user', id: randomUUID(), content: [{ type: 'text', text }], source: { kind: 'learnharness' } }
    : createUserMessageImpl({ content: [{ type: 'text', text }], source: { kind: 'learnharness' } })
  agent.followup(message)
  const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : undefined
  await sessions?.flush?.(agent.session)
  return true
}

async function stateHandler(request) {
  if (request.method !== 'GET') return jsonResponse(405, { ok: false, error: 'GET only' })
  const url = new URL(request.url, 'http://localhost')
  const session = url.searchParams.get('session') ?? ''
  const file = sessionFile(session)
  if (file === null) return jsonResponse(200, { ok: true, state: null })
  const state = await readJson(file, null)
  return jsonResponse(200, { ok: true, state: state === null ? null : stateView(state) })
}

async function answerHandler(request) {
  if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: 'POST only' })
  if (!String(request.headers.get('content-type') ?? '').startsWith('application/json')) {
    return jsonResponse(415, { ok: false, error: 'application/json required' })
  }
  let payload
  try {
    payload = await request.json()
  } catch {
    return jsonResponse(400, { ok: false, error: 'invalid JSON' })
  }
  const file = sessionFile(payload?.session ?? '')
  if (file === null) return jsonResponse(404, { ok: false, error: 'unknown session' })
  return withLock(async () => {
    const state = await readJson(file, null)
    if (state?.pending === undefined || state.pending === null) {
      return jsonResponse(404, { ok: false, error: 'no pending question' })
    }
    if (pendingExpired(state.pending)) {
      state.pending = null
      state.updatedAt = now()
      await writeJson(file, state)
      return jsonResponse(410, { ok: false, error: 'the pending question expired' })
    }
    if (String(payload.callId ?? '') !== state.pending.callId) {
      return jsonResponse(409, { ok: false, error: 'that question is no longer pending' })
    }
    const settled = settlePending(state, {
      selected: payload.selected,
      selectedList: payload.selectedList,
      confidence: payload.confidence,
      thinking: payload.thinking,
      dont_know: payload.dont_know,
    })
    await writeJson(file, state)
    await syncTopic(dirname(dirname(file)), state)
    const continued = cardRouteCtx === null
      ? false
      : await continueAfterAnswer(cardRouteCtx, payload.session, settled.entry).catch(() => false)
    return jsonResponse(200, { ok: true, verdict: settled.entry.verdict, continued })
  })
}

async function graphSummary(root) {
  const graph = await readJson(join(root, 'graph.json'), emptyGraph()).catch(() => emptyGraph())
  const propositions = Array.isArray(graph?.propositions) ? graph.propositions : []
  const chains = Array.isArray(graph?.chains) ? graph.chains : []
  const byId = new Map(propositions.map(proposition => [proposition.id, proposition]))
  return {
    total_propositions: propositions.length,
    total_chains: chains.length,
    propositions: propositions.slice(0, 40).map(proposition => ({
      id: proposition.id,
      name: proposition.name,
      statement: proposition.statement,
    })),
    chains: chains.slice(0, 40).map(chain => ({
      id: chain.id,
      premises: (chain.premises ?? []).map(id => byId.get(id)?.name ?? id),
      conclusion: byId.get(chain.conclusion)?.name ?? chain.conclusion,
    })),
  }
}

async function topicsHandler(request) {
  if (request.method !== 'GET') return jsonResponse(405, { ok: false, error: 'GET only' })
  const url = new URL(request.url, 'http://localhost')
  const session = url.searchParams.get('session') ?? ''
  const remembered = await readJson(rootsFile(), []).catch(() => [])
  const roots = session !== ''
    ? [sessionRoots.get(session)].filter(root => root !== undefined)
    : [...new Set([...sessionRoots.values(), ...(Array.isArray(remembered) ? remembered : [])])]
  if (roots.length === 0) return jsonResponse(200, { ok: true, topics: [], graphs: {} })

  const groups = await Promise.all(roots.map(async root => {
    const index = await loadTopicIndex(root)
    const items = Object.entries(index.topics ?? {}).map(([slug, topic]) => {
      const nodes = Array.isArray(topic.plan?.nodes) ? topic.plan.nodes : []
      const history = Array.isArray(topic.history) ? topic.history : []
      const touched = new Set(history.map(entry => entry.nodeId).filter(id => typeof id === 'string' && id !== ''))
      const graded = history.filter(entry => entry.verdict === 'correct' || entry.verdict === 'wrong')
      const current = nodes.find(node => node.id === topic.current)
      return {
        root,
        slug,
        session_id: topic.sessionId ?? '',
        goal: topic.goal ?? '',
        phase: topic.phase ?? 'probe',
        revision: topic.revision ?? 0,
        current: topic.current ?? '',
        current_title: current?.title ?? '',
        node_count: nodes.length,
        nodes: nodes.map(node => ({ id: node.id, title: node.title, requires: node.requires, depth: node.depth ?? 0 })),
        answered: graded.length,
        correct: graded.filter(entry => entry.verdict === 'correct').length,
        skipped: history.filter(entry => entry.verdict === 'skipped').length,
        touched_nodes: touched.size,
        recent: topic.recent ?? [],
        history,
        updatedAt: topic.updatedAt ?? '',
      }
    })
    return { root, items, graph: await graphSummary(root) }
  })).catch(() => [])
  const topics = groups.flatMap(group => group.items).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  const graphs = Object.fromEntries(groups.map(group => [group.root, group.graph]))
  return jsonResponse(200, { ok: true, topics, graphs })
}

/**
 * Mount the three loopback routes on the authenticated connection surface.
 *
 * `webServer.register` is the unauthenticated carrier: a browser request to
 * such a path is rejected with 401, which is exactly how the Learn panel once
 * came up empty. `connection.fetch` routes are dispatched by the shared `/api`
 * handler, which admits the page's signed browser cookie, so the panel can
 * read them like any other app route.
 */
function mountRoutes(ctx, connection) {
  if (cardRouteState === 'ready') return
  try {
    cardRouteCtx = ctx
    const disposers = [
      connection.fetch.register({ path: STATE_PATH, methods: ['GET'], requestBody: 'buffered', fetch: stateHandler }),
      connection.fetch.register({ path: CARD_PATH, methods: ['POST'], requestBody: 'buffered', fetch: answerHandler }),
      connection.fetch.register({ path: TOPICS_PATH, methods: ['GET'], requestBody: 'buffered', fetch: topicsHandler }),
    ]
    cardRouteState = 'ready'
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        cardRouteState = 'unknown'
        cardRouteCtx = null
        for (const dispose of disposers) Promise.resolve(dispose()).catch(() => {})
      }, 'learnharness: loopback routes')
    }
  } catch (error) {
    cardRouteState = 'failed'
    console.error('[learnharness] could not mount the loopback routes:', error)
  }
}

function ensureCardRoute(ctx) {
  if (cardRouteState === 'ready' || cardRouteState === 'failed') return
  const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
  if (connection?.fetch?.register !== undefined) {
    mountRoutes(ctx, connection)
    return
  }
  // The connection service may mount after this row: wait for it instead of
  // latching a failure, or the panel never gets a route to read.
  if (typeof ctx.inject === 'function' && cardRouteState !== 'waiting') {
    cardRouteState = 'waiting'
    try {
      ctx.inject(['connection'], inner => {
        const late = typeof inner.get === 'function' ? inner.get('connection') : undefined
        if (late?.fetch?.register !== undefined) mountRoutes(inner, late)
      })
    } catch (error) {
      cardRouteState = 'failed'
      console.error('[learnharness] could not wait for connection:', error)
    }
  }
}

function strings(config) {
  const locale = config?.language === 'en' ? 'en' : 'zh'
  return STRINGS[locale]
}

// ─── filesystem helpers ─────────────────────────────────────────────────────

let writes = Promise.resolve()

/** Serialize our own read-modify-write cycles within this process. */
function withLock(work) {
  const run = writes.then(work, work)
  writes = run.then(() => undefined, () => undefined)
  return run
}

const rememberedRoots = new Set()

function rootsFile() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'learnharness-roots.json')
}

/** Keep a small registry so the Learn page finds topics after a restart. */
async function rememberRoot(root) {
  if (rememberedRoots.has(root)) return
  rememberedRoots.add(root)
  try {
    const list = await readJson(rootsFile(), [])
    const roots = Array.isArray(list) ? list.filter(item => typeof item === 'string') : []
    if (!roots.includes(root)) await writeJson(rootsFile(), [...roots, root].slice(-50))
  } catch {
    rememberedRoots.delete(root)
  }
}

async function learningRoot(ctx, exec) {
  const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
  const root = join(cwd, 'learning')
  sessionRoots.set(String(exec.agent.id), root)
  await rememberRoot(root)
  return root
}

function safeSegment(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw new Error(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temporary, file)
}

const now = () => new Date().toISOString()

// ─── session state ──────────────────────────────────────────────────────────

function emptyTeachState(sessionId) {
  return {
    version: 1,
    sessionId,
    phase: 'probe',
    goal: '',
    plan: null,
    revision: 0,
    current: null,
    topic: '',
    counts: { checks: 0, correct: 0, wrong: 0, recalls: 0 },
    probeChecks: 0,
    pending: null,
    inbox: [],
    createdAt: now(),
  }
}

function emptyPracticeState(sessionId) {
  return {
    version: 1,
    sessionId,
    active: null,
    history: [],
    counts: { posed: 0, concluded: 0 },
    createdAt: now(),
  }
}

async function loadTeach(ctx, exec) {
  const root = await learningRoot(ctx, exec)
  const file = join(root, 'sessions', `${safeSegment(exec.agent.id)}.json`)
  const state = await readJson(file, null)
  if (state === null) return { file, root, state: emptyTeachState(exec.agent.id) }
  if (state.pending === undefined) state.pending = null
  if (!Array.isArray(state.inbox)) state.inbox = []
  if (typeof state.topic !== 'string') state.topic = ''
  await ensureTopic(root, file, state)
  return { file, root, state }
}

// ─── topics ─────────────────────────────────────────────────────────────────
//
// A topic is a named learning thread in this workspace: its snapshot (goal,
// plan, position) lives in topics.json, and the live lesson state stays in
// the session file. Resuming a topic in a new session copies the snapshot in.
// The knowledge graph and MEMORY.md stay workspace-wide, so the learner keeps
// one map across topics.

function topicSlug(goal, sessionId) {
  const ascii = String(goal ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return ascii || `lesson-${String(sessionId).replace(/[^a-zA-Z0-9]/g, '').slice(-8)}`
}

const emptyTopicIndex = () => ({ version: 1, topics: {} })

async function loadTopicIndex(root) {
  const index = await readJson(join(root, 'topics.json'), emptyTopicIndex())
  if (index === null || typeof index.topics !== 'object' || index.topics === null) return emptyTopicIndex()
  return index
}

function topicSnapshot(state) {
  const inbox = state.inbox ?? []
  return {
    sessionId: state.sessionId ?? '',
    goal: state.goal ?? '',
    phase: state.plan === null ? (state.phase ?? 'probe') : 'teach',
    plan: state.plan,
    revision: state.revision ?? 0,
    current: state.current,
    recent: inbox.slice(-5).map(entry => ({
      question: entry.question,
      selected: entry.selected ?? '',
      verdict: entry.verdict,
      answeredAt: entry.answeredAt,
    })),
    history: inbox.slice(-20).map(entry => ({
      question: entry.question,
      selected: entry.selected ?? '',
      selectedList: Array.isArray(entry.selectedList) ? entry.selectedList : (entry.selected ? [entry.selected] : []),
      verdict: entry.verdict,
      confidence: Number.isFinite(entry.confidence) ? entry.confidence : null,
      thinking: entry.thinking ?? '',
      nodeId: entry.nodeId ?? null,
      answeredAt: entry.answeredAt,
    })),
    updatedAt: now(),
  }
}

async function ensureTopic(root, file, state) {
  if (state.topic !== '') return
  if (state.plan === null && (state.goal ?? '') === '') return
  const index = await loadTopicIndex(root)
  let slug = topicSlug(state.goal, state.sessionId)
  for (let suffix = 2; index.topics[slug] !== undefined; suffix += 1) slug = `${topicSlug(state.goal, state.sessionId)}-${suffix}`
  index.topics[slug] = { createdAt: state.createdAt ?? now(), ...topicSnapshot(state) }
  await writeJson(join(root, 'topics.json'), index)
  state.topic = slug
  await writeJson(file, state)
}

async function syncTopic(root, state) {
  if (state.topic === '' || state.topic === undefined) return
  const index = await loadTopicIndex(root)
  index.topics[state.topic] = { ...(index.topics[state.topic] ?? { createdAt: now() }), ...topicSnapshot(state) }
  await writeJson(join(root, 'topics.json'), index)
}

async function loadPractice(ctx, exec) {
  const root = await learningRoot(ctx, exec)
  const file = join(root, 'practice', `${safeSegment(exec.agent.id)}.json`)
  const state = await readJson(file, null)
  return { file, state: state ?? emptyPracticeState(exec.agent.id) }
}

// ─── plan ───────────────────────────────────────────────────────────────────

function validatePlan(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('nodes must be a non-empty array of plan nodes')
  if (raw.length > 80) throw new Error('a plan holds at most 80 nodes; if you need more, the plan is too fine-grained')

  const ids = new Set()
  for (const node of raw) {
    if (typeof node?.id !== 'string' || !NODE_ID.test(node.id)) {
      throw new Error(`invalid node id ${JSON.stringify(node?.id)}: lowercase a-z, 0-9, hyphens and underscores only`)
    }
    if (ids.has(node.id)) throw new Error(`duplicate node id ${node.id}`)
    ids.add(node.id)
    if (node.requires !== undefined && !Array.isArray(node.requires)) {
      throw new Error(`node ${node.id}: requires must be an array of node ids`)
    }
  }

  const byId = new Map(raw.map(node => [node.id, node]))
  for (const node of raw) {
    for (const required of node.requires ?? []) {
      if (required === node.id) throw new Error(`node ${node.id} requires itself`)
      if (!ids.has(required)) throw new Error(`node ${node.id} requires unknown node ${JSON.stringify(required)}`)
    }
  }

  const mark = new Map()
  const visit = id => {
    const status = mark.get(id) ?? 0
    if (status === 1) throw new Error(`the plan has a cycle through ${id}`)
    if (status === 2) return
    mark.set(id, 1)
    for (const required of byId.get(id).requires ?? []) visit(required)
    mark.set(id, 2)
  }
  for (const node of raw) visit(node.id)

  const depth = new Map()
  const depthOf = id => {
    if (depth.has(id)) return depth.get(id)
    const required = byId.get(id).requires ?? []
    const value = required.length === 0 ? 0 : 1 + Math.max(...required.map(depthOf))
    depth.set(id, value)
    return value
  }
  for (const node of raw) depthOf(node.id)

  return raw.map(node => ({
    id: node.id,
    title: typeof node.title === 'string' && node.title.trim() !== '' ? node.title.trim() : node.id,
    requires: [...(node.requires ?? [])],
    depth: depth.get(node.id),
  }))
}

function planOutline(nodes) {
  return [...nodes]
    .sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id))
    .map(node => `${'  '.repeat(node.depth)}- **${node.title}** \`${node.id}\`${node.requires.length > 0 ? ` ← ${node.requires.join(', ')}` : ''}`)
    .join('\n')
}

function planMermaid(nodes) {
  const label = node => `${node.id}["${node.title.replace(/"/g, "'")}"]`
  const lines = ['graph TD']
  for (const node of nodes) lines.push(`  ${label(node)}`)
  for (const node of nodes) for (const required of node.requires) lines.push(`  ${required} --> ${node.id}`)
  return lines.join('\n')
}

function planView(state) {
  const nodes = (state.plan?.nodes ?? []).map(node => ({ ...node, depth: node.depth ?? 0 }))
  return {
    phase: state.phase,
    goal: state.goal,
    revision: state.revision,
    current: state.current ?? '',
    node_count: nodes.length,
    nodes: nodes.map(node => ({ id: node.id, title: node.title, requires: node.requires })),
    outline: nodes.length > 0 ? planOutline(nodes) : '',
    mermaid: nodes.length > 0 ? planMermaid(nodes) : '',
  }
}

// ─── knowledge graph ────────────────────────────────────────────────────────

const emptyGraph = () => ({ version: 1, updatedAt: now(), propositions: [], chains: [] })

function slugify(text) {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'proposition'
}

function findProposition(graph, reference) {
  const value = String(reference ?? '').trim()
  if (value === '') return undefined
  const lower = value.toLowerCase()
  return graph.propositions.find(item => item.id === value)
    ?? graph.propositions.find(item => item.name.toLowerCase() === lower)
    ?? graph.propositions.find(item => (item.aliases ?? []).some(alias => alias.toLowerCase() === lower))
}

function nextId(graph, prefix) {
  let index = graph.propositions.length + graph.chains.length + 1
  let id = `${prefix}_${index}`
  const taken = new Set([...graph.propositions.map(item => item.id), ...graph.chains.map(item => item.id)])
  while (taken.has(id)) {
    index += 1
    id = `${prefix}_${index}`
  }
  return id
}

function addProposition(graph, input, provenance) {
  const name = String(input?.name ?? '').trim()
  const statement = String(input?.statement ?? '').trim()
  if (name === '') throw new Error('every proposition needs a non-empty name')
  if (statement === '') throw new Error(`proposition "${name}" needs a statement`)
  const aliases = (input?.aliases ?? []).map(alias => String(alias).trim()).filter(alias => alias !== '')

  const existing = findProposition(graph, name)
  if (existing !== undefined) {
    for (const alias of [statement, ...aliases]) {
      if (alias !== existing.statement && !(existing.aliases ?? []).includes(alias)) {
        existing.aliases = [...(existing.aliases ?? []), alias]
      }
    }
    existing.provenance = [...(existing.provenance ?? []), provenance]
    existing.updatedAt = provenance.at
    return { proposition: existing, created: false }
  }

  let id = `${nextId(graph, 'p')}_${slugify(name)}`
  while (graph.propositions.some(item => item.id === id)) id = `${id}_x`
  const proposition = {
    id,
    name,
    statement,
    aliases,
    createdAt: provenance.at,
    updatedAt: provenance.at,
    provenance: [provenance],
  }
  graph.propositions.push(proposition)
  return { proposition, created: true }
}

function addChain(graph, input, provenance) {
  const premiseRefs = (input?.premises ?? []).map(item => String(item).trim()).filter(item => item !== '')
  const conclusionRef = String(input?.conclusion ?? '').trim()
  if (premiseRefs.length === 0) throw new Error('every chain needs at least one premise')
  if (conclusionRef === '') throw new Error('every chain needs a conclusion')
  const premises = premiseRefs.map(reference => {
    const found = findProposition(graph, reference)
    if (found === undefined) throw new Error(`chain premise ${JSON.stringify(reference)} is not in the graph; add the proposition first`)
    return found.id
  })
  const conclusion = findProposition(graph, conclusionRef)
  if (conclusion === undefined) throw new Error(`chain conclusion ${JSON.stringify(conclusionRef)} is not in the graph; add the proposition first`)

  const key = [...premises].sort().join('|') + '=>' + conclusion.id
  const existing = graph.chains.find(chain => [...chain.premises].sort().join('|') + '=>' + chain.conclusion === key)
  if (existing !== undefined) {
    existing.provenance = [...(existing.provenance ?? []), provenance]
    return { chain: existing, created: false }
  }
  const chain = {
    id: nextId(graph, 'c'),
    premises,
    conclusion: conclusion.id,
    note: typeof input?.note === 'string' ? input.note.trim() : '',
    createdAt: provenance.at,
    provenance: [provenance],
  }
  graph.chains.push(chain)
  return { chain, created: true }
}

function graphLine(graph, proposition) {
  const chains = graph.chains.filter(chain => chain.conclusion === proposition.id).length
  const incoming = graph.chains.filter(chain => chain.premises.includes(proposition.id)).length
  return `- \`${proposition.id}\` **${proposition.name}** — ${proposition.statement}${chains > 0 ? ` (concludes ${chains} chain${chains === 1 ? '' : 's'})` : ''}${incoming > 0 ? ` (used in ${incoming})` : ''}`
}

// ─── question helpers ───────────────────────────────────────────────────────

async function ask(ctx, exec, questions) {
  const result = await ctx.userQuestions.ask({
    questions,
    ...(exec.agent === undefined ? {} : { agent: exec.agent }),
    signal: exec.signal,
  })
  return new Map(result.answers.map(answer => [answer.id, answer]))
}

function selectedLabel(answer) {
  return answer === undefined ? '' : (answer.selected?.[0] ?? '')
}

function freeText(answer) {
  if (answer === undefined) return ''
  return String(answer.custom ?? answer.selected?.[0] ?? '').trim()
}

function confidenceValue(answer) {
  const label = selectedLabel(answer)
  const match = /^(\d{1,3})%?$/.exec(label.trim())
  return match === null ? undefined : Number(match[1])
}

function shuffled(list) {
  const copy = [...list]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1))
    ;[copy[index], copy[swap]] = [copy[swap], copy[index]]
  }
  return copy
}

function renderLines(lines) {
  return [{ type: 'text', text: lines.filter(line => line !== '').join('\n') }]
}

// ─── tools: teach ───────────────────────────────────────────────────────────

function registerTeachTools(ctx, config) {
  const text = strings(config)

  ctx.tools.register(defineLhTool({
    name: 'learn_check',
    description:
      'Ask one graded multiple-choice check and return the verdict. '
      + 'You supply the options, the correct option label (or labels), and the explanation; grading happens here, so never grade it yourself. '
      + 'The stock card blocks and returns the verdict in this turn; ui: card poses asynchronously and returns at once, and is the only surface that can grade a multi-select check or let the learner skip. '
      + 'Once a plan exists every check carries node_id and type; before the plan exists it carries neither.',
    parameters: {
      question: { type: 'string', required: true, description: 'The question shown on the card. Put all context the learner needs in it.' },
      options: {
        type: 'array',
        required: true,
        description: 'Two to six options, in the order to display them. Every wrong option should be the answer a specific wrong model would pick.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            label: { type: 'string', required: true, description: 'Option text. Must match correct_answer exactly.' },
            description: { type: 'string', description: 'Optional one-line clarification.' },
          },
        },
      },
      correct_answer: { type: 'string', description: 'Exact label of the one correct option. Give this or correct_answers, never both.' },
      correct_answers: {
        type: 'array',
        items: { type: 'string' },
        description: 'Two or more exact labels for a multi-select check (the learner must pick every one and nothing else). ui: card only.',
      },
      explanation: { type: 'string', required: true, description: 'Why that option is right; shown after grading.' },
      node_id: { type: 'string', description: 'Plan node this question is about. Required once a plan exists; the latest tagged node is the session position.' },
      type: {
        type: 'string',
        enum: ['predict', 'check'],
        description: 'predict is posed before teaching the step; check verifies a step already taught. Required once a plan exists.',
      },
      ask_confidence: { type: 'boolean', description: 'Also ask the learner for a 0-100 confidence in the same card. Use while probing and on fragile checks.' },
      ask_reasoning: { type: 'boolean', description: 'Also ask for one or two sentences of reasoning in the same card. Use while probing.' },
      allow_dont_know: { type: 'boolean', description: "Add an explicit I-don't-know option. Defaults to true." },
      allow_skip: { type: 'boolean', description: 'Offer a Skip control on the docked card in addition to the options. Defaults to true; a skip is recorded as a skipped verdict, not silence.' },
      ui: {
        type: 'string',
        enum: ['card'],
        description: 'card is asynchronous: it writes the question, returns immediately, and the learner answers in the dock above the composer. End your turn after posing; the next turn reads the verdict with learn_status. Omit for the stock blocking question card.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          verdict: { type: 'string', description: 'correct, wrong, dont_know, or skipped.' },
          selected: { type: 'string' },
          expected: { type: 'string' },
          explanation: { type: 'string' },
          node_id: { type: 'string' },
          question_type: { type: 'string' },
          confidence: { type: 'number' },
          reasoning: { type: 'string' },
          phase: { type: 'string' },
          next: { type: 'string', description: 'continue or repair.' },
        },
      },
      render: (_args, value) => renderLines([
        `verdict: ${value.verdict}`,
        value.selected ? `learner picked: ${value.selected}` : 'learner skipped the question',
        `expected: ${value.expected}`,
        value.confidence === undefined ? '' : `confidence: ${value.confidence}%`,
        value.reasoning ? `reasoning: ${value.reasoning}` : '',
        `explanation: ${value.explanation}`,
        value.node_id ? `node: ${value.node_id}` : '',
        `phase: ${value.phase}`,
        value.next === 'repair' ? 'This step did not land. Diagnose, repair, and re-check before building on it.' : 'The step landed; continue one reasoning step at a time.',
      ]),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('learn_check requires a live agent session')
      const pre = await loadTeach(ctx, exec)
      const phase = pre.state.plan === null ? 'probe' : 'teach'

      if (phase === 'teach') {
        if (args.node_id === undefined || args.node_id === '') throw new Error('node_id is required once a plan exists; for an off-map question use ask_user_question')
        if (!pre.state.plan.nodes.some(node => node.id === args.node_id)) {
          throw new Error(`unknown node_id ${JSON.stringify(args.node_id)}; use one of: ${pre.state.plan.nodes.map(node => node.id).join(', ')}`)
        }
        if (args.type === undefined) throw new Error('type is required once a plan exists: predict before teaching a step, check after')
      } else if (args.node_id !== undefined && args.node_id !== '') {
        throw new Error('node_id is only valid after the plan exists; probing has no plan')
      }

      const labels = []
      for (const option of args.options) {
        const label = String(option.label ?? '').trim()
        if (label === '') throw new Error('every option needs a non-empty label')
        if (labels.includes(label)) throw new Error(`duplicate option label ${JSON.stringify(label)}`)
        labels.push(label)
      }
      if (labels.length < 2) throw new Error('a check needs at least two options')
      const single = args.correct_answer === undefined ? '' : String(args.correct_answer).trim()
      const listed = Array.isArray(args.correct_answers)
        ? args.correct_answers.map(label => String(label).trim()).filter(label => label !== '')
        : []
      if ((single === '') === (listed.length === 0)) {
        throw new Error('give correct_answer for a single-answer check, or correct_answers with two or more labels for a multi-select check — exactly one of them')
      }
      if (listed.length === 1) throw new Error('correct_answers needs at least two labels; use correct_answer for one')
      const wanted = single !== '' ? [single] : [...new Set(listed)]
      for (const label of wanted) {
        if (!labels.includes(label)) throw new Error(`correct answer ${JSON.stringify(label)} is not one of the option labels: ${labels.join(' | ')}`)
      }
      const expected = wanted[0]
      if (wanted.length > 1 && args.ui !== 'card') {
        throw new Error('a multi-select check needs ui: "card"; the stock question card takes one answer')
      }

      if (args.ui === 'card') {
        ensureCardRoute(ctx)
        return withLock(async () => {
          const { file, state } = await loadTeach(ctx, exec)
          if (state.pending !== null && !pendingExpired(state.pending)) {
            throw new Error(`a question is already pending (${state.pending.callId}); call learn_status before posing another`)
          }
          const allowDontKnow = args.allow_dont_know !== false
          const options = seededOrder(String(exec.callId), labels.length).map(index => labels[index])
          if (allowDontKnow && !labels.includes(text.dontKnow)) options.push(text.dontKnow)
          if (phase === 'probe') state.probeChecks = (state.probeChecks ?? 0) + 1
          state.pending = {
            callId: String(exec.callId),
            question: String(args.question),
            options,
            correct: expected,
            correctList: wanted,
            explanation: String(args.explanation ?? ''),
            nodeId: args.node_id ?? null,
            questionType: args.type ?? null,
            askConfidence: args.ask_confidence === true,
            askReasoning: args.ask_reasoning === true,
            allowSkip: args.allow_skip !== false,
            dontKnowLabel: allowDontKnow ? text.dontKnow : '',
            createdAt: now(),
          }
          state.updatedAt = now()
          await writeJson(file, state)

          return {
            posed: true,
            call_id: state.pending.callId,
            question: state.pending.question,
            options,
            phase,
          }
        })
      }

      const allowDontKnow = args.allow_dont_know !== false
      const shown = shuffled(labels).map(label => ({ label }))
      if (allowDontKnow && !labels.includes(text.dontKnow)) shown.push({ label: text.dontKnow, description: text.dontKnowHint })

      const questions = [{
        id: 'check',
        question: args.question,
        options: shown,
        ...(args.type === 'predict' ? { header: 'Predict' } : {}),
      }]
      if (args.ask_confidence === true) {
        questions.push({
          id: 'confidence',
          question: text.confidenceQuestion,
          options: text.confidenceOptions.map(([label, description]) => ({ label, description })),
        })
      }
      if (args.ask_reasoning === true) {
        questions.push({ id: 'reasoning', question: text.reasoningQuestion })
      }

      const answers = await ask(ctx, exec, questions)
      const picked = selectedLabel(answers.get('check'))
      const confidence = confidenceValue(answers.get('confidence'))
      const reasoning = freeText(answers.get('reasoning'))

      let verdict = 'skipped'
      if (picked === text.dontKnow) verdict = 'dont_know'
      else if (picked !== '') verdict = picked === expected ? 'correct' : 'wrong'

      return withLock(async () => {
        const { file, root, state } = await loadTeach(ctx, exec)
        state.counts.checks += 1
        if (phase === 'probe') state.probeChecks = (state.probeChecks ?? 0) + 1
        if (verdict === 'correct') state.counts.correct += 1
        if (verdict === 'wrong' || verdict === 'dont_know') state.counts.wrong += 1
        if (args.node_id !== undefined && args.node_id !== '') state.current = args.node_id
        recordInbox(state, {
          callId: String(exec.callId),
          kind: 'check',
          question: String(args.question),
          nodeId: args.node_id ?? null,
          questionType: args.type ?? null,
          selected: picked,
          text: '',
          confidence,
          thinking: reasoning,
          verdict,
          correct: verdict === 'correct',
          explanation: String(args.explanation ?? ''),
          answeredAt: now(),
          deliveredAt: now(),
        })
        state.updatedAt = now()
        await writeJson(file, state)
        await syncTopic(root, state)

        return {
          verdict,
          selected: picked,
          expected,
          explanation: String(args.explanation ?? ''),
          ...(args.node_id === undefined ? {} : { node_id: args.node_id }),
          ...(args.type === undefined ? {} : { question_type: args.type }),
          ...(confidence === undefined ? {} : { confidence }),
          ...(reasoning === '' ? {} : { reasoning }),
          phase,
          next: verdict === 'correct' ? 'continue' : 'repair',
        }
      })
    },
  }))

  ctx.tools.register(defineLhTool({
    name: 'learn_start',
    description:
      'Create or resume a learning topic in this workspace and bind it to this session. Resuming copies the topic snapshot (goal, plan, position) into the session, '
      + 'so a new session continues an old lesson. Call it when the learner names a goal or asks to continue a topic; omit slug to create a new topic from the goal.',
    parameters: {
      goal: { type: 'string', required: true, description: 'What the learner wants to understand, in one sentence.' },
      slug: { type: 'string', description: 'Existing topic to resume (see learn_topics). Omit to start a new topic.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          slug: { type: 'string' },
          goal: { type: 'string' },
          resumed: { type: 'boolean' },
          phase: { type: 'string' },
          revision: { type: 'number' },
          current: { type: 'string' },
          node_count: { type: 'number' },
        },
      },
      render: (_args, value) => renderLines([
        `${value.resumed ? 'resumed' : 'created'} topic ${value.slug}: ${value.goal}`,
        `phase: ${value.phase}${value.revision ? ` · plan v${value.revision} · ${value.node_count} nodes · current: ${value.current || '(none)'}` : ''}`,
        value.phase === 'probe' ? 'Next: probe the strands the goal depends on, then learn_plan.' : 'Next: continue from the current node, one reasoning step at a time.',
      ]),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('learn_start requires a live agent session')
      return withLock(async () => {
        const { file, root, state } = await loadTeach(ctx, exec)
        const goal = String(args.goal ?? '').trim()
        if (goal === '') throw new Error('goal must not be empty')
        const index = await loadTopicIndex(root)

        const requested = String(args.slug ?? '').trim()
        if (requested !== '' && !NODE_ID.test(requested)) {
          throw new Error('slug must be lowercase a-z, 0-9, hyphens or underscores')
        }
        let slug = requested
        const existing = slug === '' ? undefined : index.topics[slug]
        if (slug === '') {
          const base = topicSlug(goal, exec.agent.id)
          slug = base
          for (let suffix = 2; index.topics[slug] !== undefined; suffix += 1) slug = `${base}-${suffix}`
        }

        state.topic = slug
        state.goal = goal
        if (existing !== undefined && existing.plan) {
          state.plan = existing.plan
          state.revision = existing.revision ?? 0
          state.current = existing.current ?? null
          state.phase = 'teach'
        } else if (state.plan === null) {
          state.phase = 'probe'
        }
        state.updatedAt = now()
        await writeJson(file, state)
        await syncTopic(root, state)

        return {
          slug,
          goal: state.goal,
          resumed: existing !== undefined,
          phase: state.plan === null ? 'probe' : 'teach',
          revision: state.revision ?? 0,
          current: state.current ?? '',
          node_count: state.plan?.nodes?.length ?? 0,
        }
      })
    },
  }))

  ctx.tools.register(defineLhTool({
    name: 'learn_topics',
    description: 'List the learning topics in this workspace with their phase, plan revision and position. Use it to pick a topic to resume before learn_start.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          current: { type: 'string' },
          topics: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                slug: { type: 'string' },
                goal: { type: 'string' },
                phase: { type: 'string' },
                revision: { type: 'number' },
                current: { type: 'string' },
                node_count: { type: 'number' },
                updatedAt: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => renderLines([
        (value.topics ?? []).length === 0 ? 'no topics yet: learn_start with a goal creates one.' : `topics in this workspace (${value.topics.length}):`,
        ...(value.topics ?? []).map(topic => `- ${topic.slug}${topic.slug === value.current ? ' ← current' : ''}: ${topic.goal} · ${topic.phase}${topic.revision ? ` · v${topic.revision}` : ''}${topic.node_count ? ` · ${topic.node_count} nodes` : ''}`),
      ]),
    },
    async execute(_args, exec) {
      if (exec.agent === undefined) throw new Error('learn_topics requires a live agent session')
      const root = await learningRoot(ctx, exec)
      const index = await loadTopicIndex(root)
      const { state } = await loadTeach(ctx, exec)
      const topics = Object.entries(index.topics)
        .map(([slug, topic]) => ({
          slug,
          goal: topic.goal ?? '',
          phase: topic.phase ?? 'probe',
          revision: topic.revision ?? 0,
          current: topic.current ?? '',
          node_count: Array.isArray(topic.plan?.nodes) ? topic.plan.nodes.length : 0,
          updatedAt: topic.updatedAt ?? '',
        }))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      return { current: state.topic ?? '', topics }
    },
  }))

  ctx.tools.register(defineLhTool({
    name: 'learn_status',
    description:
      'Read the session position and every answer the learner has submitted but you have not seen: phase, goal, plan position, the pending question, '
      + 'and recently settled answers with their verdict, confidence and reasoning. Call it after a card answer arrives, at the start of a turn, or whenever you are unsure where the lesson stands. '
      + 'Reading marks those answers delivered.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          phase: { type: 'string' },
          goal: { type: 'string' },
          current: { type: 'string' },
          revision: { type: 'number' },
          pending: {
            type: 'object',
            additionalProperties: true,
            properties: {
              callId: { type: 'string' },
              question: { type: 'string' },
              options: { type: 'array', items: { type: 'string' } },
              nodeId: { type: 'string' },
              questionType: { type: 'string' },
            },
          },
          unread: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                callId: { type: 'string' },
                nodeId: { type: 'string' },
                questionType: { type: 'string' },
                selected: { type: 'string' },
                text: { type: 'string' },
                confidence: { type: 'number' },
                thinking: { type: 'string' },
                verdict: { type: 'string' },
                correct: { type: 'boolean' },
                explanation: { type: 'string' },
              },
            },
          },
          outline: { type: 'string' },
        },
      },
      render: (_args, value) => renderLines([
        `phase: ${value.phase}${value.goal ? ` · goal: ${value.goal}` : ''}`,
        value.revision ? `plan v${value.revision} · current: ${value.current ?? '(none)'}` : 'no plan yet',
        value.pending ? `⚠ pending question ${value.pending.callId} [${value.pending.nodeId ?? 'off-map'}] ${value.pending.question}` : '',
        (value.unread ?? []).length === 0 ? '' : `\nanswers to process:\n${value.unread.map(entry => `- ${entry.questionType ?? 'check'}${entry.nodeId ? ` [${entry.nodeId}]` : ''}: ${entry.selected || entry.text || '(empty)'} → ${entry.verdict}${entry.confidence === undefined ? '' : ` · confidence ${entry.confidence}%`}${entry.thinking ? ` · thinking: ${entry.thinking}` : ''}`).join('\n')}`,
        (value.unread ?? []).length === 0 && !value.pending ? 'nothing new: continue from the plan position.' : '',
        value.outline ? `\n${value.outline}` : '',
      ]),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('learn_status requires a live agent session')
      return withLock(async () => {
        const { file, state } = await loadTeach(ctx, exec)
        const unread = (state.inbox ?? []).filter(entry => entry.deliveredAt === null || entry.deliveredAt === undefined)
        const pending = pendingView(state.pending)
        if (pending === null && state.pending !== null) state.pending = null
        for (const entry of unread) entry.deliveredAt = now()
        if (unread.length > 0 || pending === null) {
          state.updatedAt = now()
          await writeJson(file, state)
        }
        return {
          phase: state.plan === null ? 'probe' : 'teach',
          topic: state.topic ?? '',
          goal: state.goal,
          current: state.current ?? '',
          revision: state.revision,
          ...(pending === null ? {} : { pending }),
          unread: unread.map(entry => ({
            callId: entry.callId,
            nodeId: entry.nodeId ?? '',
            questionType: entry.questionType ?? '',
            selected: entry.selected ?? '',
            text: entry.text ?? '',
            ...(entry.confidence === undefined ? {} : { confidence: entry.confidence }),
            thinking: entry.thinking ?? '',
            verdict: entry.verdict,
            correct: entry.correct === true,
            explanation: entry.explanation ?? '',
          })),
          outline: state.plan === null ? '' : planOutline(state.plan.nodes.map(node => ({ ...node, depth: node.depth ?? 0 }))),
        }
      })
    },
  }))

  ctx.tools.register(defineLhTool({
    name: 'learn_answer',
    description:
      'Record the learner\'s answer when it arrived as chat text instead of the card, or when no card UI is available (CLI, headless). '
      + 'Settles the pending question, grades a multiple-choice pick, and returns the verdict immediately. Do not call it while the card answer is still on its way.',
    parameters: {
      selected: { type: 'string', description: 'The option label the learner chose.' },
      text: { type: 'string', description: 'Free-text answer when the learner wrote instead of picking an option.' },
      thinking: { type: 'string', description: 'The learner\'s reasoning, in their words.' },
      confidence: { type: 'number', description: '0-100 confidence, when the learner stated one.' },
      dont_know: { type: 'boolean', description: 'The learner said they do not know.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          verdict: { type: 'string' },
          selected: { type: 'string' },
          expected: { type: 'string' },
          explanation: { type: 'string' },
          node_id: { type: 'string' },
        },
      },
      render: (_args, value) => renderLines([
        `verdict: ${value.verdict}`,
        value.selected ? `learner picked: ${value.selected}` : '',
        `expected: ${value.expected}`,
        value.explanation ? `explanation: ${value.explanation}` : '',
        value.node_id ? `node: ${value.node_id}` : '',
        value.verdict === 'correct' ? 'The step landed; continue one reasoning step at a time.' : 'This step did not land: diagnose and repair before building on it.',
      ]),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('learn_answer requires a live agent session')
      return withLock(async () => {
        const { file, root, state } = await loadTeach(ctx, exec)
        if (state.pending === null || state.pending === undefined) {
          throw new Error('there is no pending question to answer')
        }
        if (pendingExpired(state.pending)) {
          state.pending = null
          state.updatedAt = now()
          await writeJson(file, state)
          throw new Error('the pending question expired; pose it again')
        }
        const settled = settlePending(state, {
          selected: args.selected,
          text: args.text,
          thinking: args.thinking,
          confidence: args.confidence,
          dont_know: args.dont_know === true,
          delivered: true,
        })
        await writeJson(file, state)
        await syncTopic(root, state)
        return {
          verdict: settled.entry.verdict,
          selected: settled.entry.selected,
          expected: Array.isArray(settled.pending.correctList) && settled.pending.correctList.length > 1
            ? settled.pending.correctList.join(' | ')
            : settled.pending.correct,
          explanation: settled.pending.explanation ?? '',
          ...(settled.pending.nodeId ? { node_id: settled.pending.nodeId } : {}),
        }
      })
    },
  }))

  ctx.tools.register(defineLhTool({
    name: 'learn_recall',
    description:
      "Ask the learner to explain something in their own words (free text) and return the answer together with the committed answer you supplied. "
      + 'No grading happens here: you grade strictly against the commitment and never revise it after reading the answer. '
      + 'Before a plan exists it is probing; afterwards it carries node_id.',
    parameters: {
      question: { type: 'string', required: true, description: 'The question shown on the card.' },
      committed_answer: {
        type: 'string',
        required: true,
        description: 'The full correct answer in your own words, reasoning included, fixed before the learner sees the question.',
      },
      node_id: { type: 'string', description: 'Plan node this question is about. Required once a plan exists.' },
      type: {
        type: 'string',
        enum: ['predict', 'check'],
        description: 'predict is posed before teaching the step; check verifies a step already taught. Required once a plan exists.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          answer: { type: 'string' },
          committed: { type: 'string' },
          node_id: { type: 'string' },
          question_type: { type: 'string' },
          phase: { type: 'string' },
        },
      },
      render: (_args, value) => renderLines([
        value.answer ? `learner answer:\n${value.answer}` : 'learner left the answer empty',
        `committed answer:\n${value.committed}`,
        value.node_id ? `node: ${value.node_id}` : '',
        `phase: ${value.phase}`,
        'Grade strictly against the committed answer; do not revise the commitment after reading the answer.',
      ]),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('learn_recall requires a live agent session')
      const pre = await loadTeach(ctx, exec)
      const phase = pre.state.plan === null ? 'probe' : 'teach'
      if (phase === 'teach') {
        if (args.node_id === undefined || args.node_id === '') throw new Error('node_id is required once a plan exists')
        if (!pre.state.plan.nodes.some(node => node.id === args.node_id)) {
          throw new Error(`unknown node_id ${JSON.stringify(args.node_id)}`)
        }
        if (args.type === undefined) throw new Error('type is required once a plan exists')
      } else if (args.node_id !== undefined && args.node_id !== '') {
        throw new Error('node_id is only valid after the plan exists')
      }

      const answers = await ask(ctx, exec, [{ id: 'recall', question: args.question }])
      const answer = freeText(answers.get('recall'))

      return withLock(async () => {
        const { file, state } = await loadTeach(ctx, exec)
        state.counts.recalls += 1
        if (args.node_id !== undefined && args.node_id !== '') state.current = args.node_id
        state.updatedAt = now()
        await writeJson(file, state)

        return {
          answer,
          committed: String(args.committed_answer ?? ''),
          ...(args.node_id === undefined ? {} : { node_id: args.node_id }),
          ...(args.type === undefined ? {} : { question_type: args.type }),
          phase,
        }
      })
    },
  }))

  ctx.tools.register(defineLhTool({
    name: 'learn_plan',
    description:
      "Read or replace this session's dependency plan. With no nodes it returns the current phase, goal, plan and position. "
      + 'Passing nodes validates the DAG (unique slugs, known requirements, no cycles) and returns a Markdown outline to show the learner. '
      + 'Replacing the plan always ends probing and starts teaching.',
    parameters: {
      goal: { type: 'string', description: 'The concrete goal understanding, in the learner\'s terms. Send it on the first plan.' },
      present: { type: 'boolean', description: 'Show the plan review card after saving. Defaults to true; set false only when the learner already confirmed this exact plan.' },
      nodes: {
        type: 'array',
        description: 'The complete plan; a later call replaces the previous plan.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true, description: 'Permanent slug: lowercase a-z, 0-9, hyphens, underscores.' },
            title: { type: 'string', required: true, description: 'Short landmark label shown on the map.' },
            requires: { type: 'array', description: 'Node ids that must be understood first.', items: { type: 'string' } },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          phase: { type: 'string' },
          goal: { type: 'string' },
          revision: { type: 'number' },
          current: { type: 'string' },
          node_count: { type: 'number' },
          nodes: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                requires: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          outline: { type: 'string' },
          mermaid: { type: 'string' },
          approval: { type: 'string', description: 'approved, revise, or dismissed when the review card was shown.' },
          feedback: { type: 'string' },
        },
      },
      render: (_args, value) => renderLines([
        `phase: ${value.phase}${value.goal ? ` · goal: ${value.goal}` : ''}`,
        value.node_count ? `plan v${value.revision} · ${value.node_count} nodes · current: ${value.current ?? '(none)'}` : 'no plan yet',
        value.outline ? `\n${value.outline}` : '',
        value.approval === 'approved' ? 'The learner approved the plan: begin the first node now, one reasoning step at a time.'
          : value.approval === 'revise' ? 'The learner asked for changes: incorporate the feedback, rewrite the plan, and present it again.'
            : value.approval === 'dismissed' ? 'The review card closed without a decision: ask what should change and do not start teaching.'
              : value.outline ? 'Show this outline, then let the learner confirm before teaching.' : '',
      ]),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('learn_plan requires a live agent session')
      const view = await withLock(async () => {
        const { file, root, state } = await loadTeach(ctx, exec)

        if (args.nodes === undefined) {
          if (args.goal !== undefined && args.goal.trim() !== '') {
            state.goal = args.goal.trim()
            state.updatedAt = now()
            await writeJson(file, state)
          }
          return planView(state)
        }

        if (state.plan === null && (state.probeChecks ?? 0) < 2) {
          throw new Error('probe before planning: a new goal needs at least two probe checks (learn_check with no node_id) so the plan starts from evidence, not from the memory. Resume a topic with learn_start(slug) when this is a continuation.')
        }
        const nodes = validatePlan(args.nodes)
        const revision = (state.revision ?? 0) + 1
        state.plan = {
          revision,
          nodes: nodes.map(node => ({ id: node.id, title: node.title, requires: node.requires, depth: node.depth })),
          updatedAt: now(),
        }
        state.revision = revision
        state.phase = 'teach'
        if (args.goal !== undefined && args.goal.trim() !== '') state.goal = args.goal.trim()
        if (state.current === null || !nodes.some(node => node.id === state.current)) {
          const roots = nodes.filter(node => node.requires.length === 0).sort((a, b) => a.id.localeCompare(b.id))
          state.current = (roots[0] ?? nodes[0]).id
        }
        state.updatedAt = now()
        await writeJson(file, state)
        if (state.topic === '') await ensureTopic(root, file, state)
        await syncTopic(root, state)

        return {
          phase: state.phase,
          goal: state.goal,
          revision,
          current: state.current ?? '',
          node_count: nodes.length,
          nodes: nodes.map(node => ({ id: node.id, title: node.title, requires: node.requires })),
          outline: planOutline(nodes),
          mermaid: planMermaid(nodes),
        }
      })

      if (args.nodes === undefined || args.present === false) return view

      const detail = `${view.goal ? `Goal: ${view.goal}\n\n` : ''}${view.outline}`
      const answers = await ask(ctx, exec, [{
        id: 'plan',
        question: text.planQuestion,
        detail,
        options: [
          { label: text.planApprove, description: text.planApproveDescription },
          { label: text.planRevise, description: text.planReviseDescription },
        ],
        intent: { kind: 'plan-review', detail, approve: text.planApprove },
      }])
      const answer = answers.get('plan')
      const picked = selectedLabel(answer)
      const feedback = freeText(answer)
      const approval = picked === text.planApprove
        ? 'approved'
        : picked === text.planRevise || feedback !== '' ? 'revise' : 'dismissed'
      return { ...view, approval, ...(feedback === '' ? {} : { feedback }) }

    },
  }))
}

// ─── tools: memory ──────────────────────────────────────────────────────────

const MEMORY_LIMIT = 20_000

function registerMemoryTools(ctx) {
  ctx.tools.register(defineLhTool({
    name: 'learn_memory',
    description:
      'Read or replace this workspace\'s learning memory at learning/MEMORY.md: the distilled state that carries across sessions '
      + '(goal, what the learner holds and where the edge is, plan revision and position, what landed, what is shaky, open threads). '
      + 'Read it at the start of a session; write it at phase boundaries and when a step or problem genuinely resolves something. '
      + 'It is not a transcript: record conclusions and evidence, not the conversation.',
    parameters: {
      action: { type: 'string', required: true, enum: ['read', 'write'], description: 'read returns the current memory; write replaces it.' },
      content: { type: 'string', description: 'Full replacement markdown for action write. Keep it condensed; 20,000 characters maximum.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          path: { type: 'string' },
          content: { type: 'string' },
          bytes: { type: 'number' },
          empty: { type: 'boolean' },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => renderLines([
        value.action === 'write'
          ? `memory written: ${value.path} (${value.bytes} bytes)`
          : value.empty === true
            ? `memory is empty: ${value.path}`
            : `memory: ${value.path} (${value.bytes} bytes)${value.truncated === true ? ', truncated' : ''}`,
        value.action === 'read' && value.empty !== true ? `\n${value.content}` : '',
      ]),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('learn_memory requires a live agent session')
      return withLock(async () => {
        const root = await learningRoot(ctx, exec)
        const file = join(root, 'MEMORY.md')

        if (args.action === 'read') {
          let content = ''
          try {
            content = await readFile(file, 'utf8')
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error
          }
          const truncated = content.length > MEMORY_LIMIT
          return {
            action: 'read',
            path: file,
            content: truncated ? `${content.slice(0, MEMORY_LIMIT)}\n\n[truncated]` : content,
            bytes: Buffer.byteLength(content, 'utf8'),
            empty: content.trim() === '',
            truncated,
          }
        }

        const content = String(args.content ?? '').trim()
        if (content === '') throw new Error('action write needs non-empty markdown content')
        if (content.length > MEMORY_LIMIT) {
          throw new Error(`memory is ${content.length} characters; condense it below ${MEMORY_LIMIT} characters`)
        }
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, `${content}\n`, 'utf8')
        return { action: 'write', path: file, content, bytes: Buffer.byteLength(content, 'utf8'), empty: false, truncated: false }
      })
    },
  }))
}

// ─── tools: graph ───────────────────────────────────────────────────────────

function registerGraphTools(ctx) {
  ctx.tools.register(defineLhTool({
    name: 'learn_graph',
    description:
      'Read or extend the workspace knowledge graph of propositions and jointly-entailing reasoning chains, stored at learning/graph.json. '
      + 'Propositions are claims; a chain records premises that together imply a conclusion. The graph records what was taught, never a mastery judgement.',
    parameters: {
      action: { type: 'string', required: true, enum: ['add', 'find', 'list'], description: 'add writes; find searches; list returns the graph.' },
      propositions: {
        type: 'array',
        description: 'Propositions to add. A claim that already exists (same name or alias) is merged, not duplicated.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true, description: 'Short display label, not the full claim.' },
            statement: { type: 'string', required: true, description: 'The proposition as a complete, objective claim.' },
            aliases: { type: 'array', description: 'Other wordings the learner may use.', items: { type: 'string' } },
          },
        },
      },
      chains: {
        type: 'array',
        description: 'Reasoning chains to add. Endpoints are proposition ids or names already in the graph.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            premises: { type: 'array', required: true, description: 'Proposition references used together.', items: { type: 'string' } },
            conclusion: { type: 'string', required: true, description: 'Proposition reference that follows.' },
            note: { type: 'string', description: 'Optional short statement of the reasoning move.' },
          },
        },
      },
      query: { type: 'string', description: 'Substring to search for with action find.' },
      limit: { type: 'number', description: 'Maximum entries to return. Defaults to 40, maximum 200.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: { type: 'string' },
          total_propositions: { type: 'number' },
          total_chains: { type: 'number' },
          added_propositions: { type: 'array', items: { type: 'string' } },
          added_chains: { type: 'array', items: { type: 'string' } },
          lines: { type: 'array', items: { type: 'string' } },
          truncated: { type: 'boolean' },
        },
      },
      render: (_args, value) => renderLines([
        `${value.total_propositions ?? 0} propositions · ${value.total_chains ?? 0} chains`,
        (value.added_propositions ?? []).length > 0 ? `added: ${value.added_propositions.join(', ')}` : '',
        (value.added_chains ?? []).length > 0 ? `added chains: ${value.added_chains.join(', ')}` : '',
        ...(value.lines ?? []),
        value.truncated === true ? '(truncated; raise limit or narrow the query)' : '',
      ]),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('learn_graph requires a live agent session')
      return withLock(async () => {
        const root = await learningRoot(ctx, exec)
        const file = join(root, 'graph.json')
        const graph = await readJson(file, emptyGraph())
        const provenance = { sessionId: String(exec.agent.id), at: now() }

        const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(200, Math.floor(args.limit))) : 40

        if (args.action === 'add') {
          if ((args.propositions ?? []).length === 0 && (args.chains ?? []).length === 0) {
            throw new Error('action add needs at least one proposition or chain')
          }
          if (graph.propositions.length > 4000) throw new Error('graph is full (4000 propositions); prune it before adding more')
          const addedPropositions = []
          const addedChains = []
          for (const input of args.propositions ?? []) {
            const { proposition } = addProposition(graph, input, provenance)
            addedPropositions.push(proposition.id)
          }
          for (const input of args.chains ?? []) {
            const { chain } = addChain(graph, input, provenance)
            addedChains.push(chain.id)
          }
          graph.updatedAt = now()
          await writeJson(file, graph)
          return {
            action: 'add',
            total_propositions: graph.propositions.length,
            total_chains: graph.chains.length,
            added_propositions: [...new Set(addedPropositions)],
            added_chains: [...new Set(addedChains)],
            lines: [],
          }
        }

        let propositions = graph.propositions
        let truncated = false
        if (args.action === 'find') {
          const query = String(args.query ?? '').trim().toLowerCase()
          if (query === '') throw new Error('action find needs a non-empty query')
          propositions = propositions.filter(item =>
            item.name.toLowerCase().includes(query)
            || item.statement.toLowerCase().includes(query)
            || (item.aliases ?? []).some(alias => alias.toLowerCase().includes(query)))
        }
        if (propositions.length > limit) {
          propositions = propositions.slice(0, limit)
          truncated = true
        }
        const lines = propositions.map(proposition => graphLine(graph, proposition))
        if (args.action === 'list' && graph.chains.length > 0) {
          const shown = new Set(propositions.map(item => item.id))
          const chains = graph.chains.filter(chain => shown.has(chain.conclusion)).slice(0, 60)
          lines.push('', 'chains:')
          for (const chain of chains) {
            const conclusion = graph.propositions.find(item => item.id === chain.conclusion)
            lines.push(`- \`${chain.id}\` ${chain.premises.join(' + ')} → ${conclusion?.name ?? chain.conclusion}${chain.note ? ` — ${chain.note}` : ''}`)
          }
        }

        return {
          action: args.action,
          total_propositions: graph.propositions.length,
          total_chains: graph.chains.length,
          added_propositions: [],
          added_chains: [],
          lines,
          truncated,
        }
      })
    },
  }))
}

// ─── tools: practice ────────────────────────────────────────────────────────

function registerPracticeTools(ctx, config) {
  const text = strings(config)

  ctx.tools.register(defineLhTool({
    name: 'learn_problem',
    description:
      'Pose one practice problem through the learner question card and collect the first attempt. '
      + 'Commit the full model solution before calling: it is stored and revealed only by learn_conclude. One problem may be active at a time.',
    parameters: {
      statement: {
        type: 'string',
        required: true,
        description: 'The complete problem as the learner sees it. Put everything needed to parse the situation here; never announce the target proposition.',
      },
      committed_solution: {
        type: 'string',
        required: true,
        description: 'Your own worked solution with its moves in order, fixed before the learner sees anything. Never a hope; solve and shortcut-hunt first.',
      },
      target: {
        type: 'array',
        description: 'Proposition ids from learn_graph that this problem exercises.',
        items: { type: 'string' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          problem_id: { type: 'string' },
          attempt: { type: 'number' },
          submission: { type: 'string' },
          target: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => renderLines([
        `problem ${value.problem_id} posed (attempt ${value.attempt})`,
        value.submission ? `submission:\n${value.submission}` : 'the learner submitted nothing',
        'The solution stays hidden until learn_conclude. Treat this as a working trace unless it claims an answer.',
      ]),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('learn_problem requires a live agent session')
      const pre = await loadPractice(ctx, exec)
      if (pre.state.active !== null) throw new Error(`problem ${pre.state.active.id} is still active; conclude it before posing another`)

      const answers = await ask(ctx, exec, [{ id: 'problem', question: args.statement }])
      const submission = freeText(answers.get('problem'))

      return withLock(async () => {
        const { file, state } = await loadPractice(ctx, exec)
        if (state.active !== null) throw new Error(`problem ${state.active.id} is still active; conclude it before posing another`)

        const id = `pr_${state.counts.posed + 1}`
        state.active = {
          id,
          statement: String(args.statement),
          committed_solution: String(args.committed_solution),
          target: args.target ?? [],
          posedAt: now(),
          submissions: [submission],
        }
        state.counts.posed += 1
        state.updatedAt = now()
        await writeJson(file, state)

        return { problem_id: id, attempt: 1, submission, target: state.active.target }
      })
    },
  }))

  ctx.tools.register(defineLhTool({
    name: 'learn_submit',
    description:
      'Collect the next attempt on the active practice problem. Use it after a nudge; a hint is one rung per request, so call it again only when the learner responds.',
    parameters: {
      problem_id: { type: 'string', required: true, description: 'The id returned by learn_problem.' },
      prompt: { type: 'string', description: 'Optional line shown above the answer box.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          problem_id: { type: 'string' },
          attempt: { type: 'number' },
          submission: { type: 'string' },
        },
      },
      render: (_args, value) => renderLines([
        `problem ${value.problem_id} · attempt ${value.attempt}`,
        value.submission ? `submission:\n${value.submission}` : 'the learner submitted nothing',
      ]),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('learn_submit requires a live agent session')
      const pre = await loadPractice(ctx, exec)
      if (pre.state.active === null) throw new Error('there is no active problem; pose one with learn_problem')
      if (pre.state.active.id !== args.problem_id) throw new Error(`the active problem is ${pre.state.active.id}, not ${JSON.stringify(args.problem_id)}`)

      const question = typeof args.prompt === 'string' && args.prompt.trim() !== '' ? args.prompt.trim() : text.submitQuestion
      const answers = await ask(ctx, exec, [{ id: 'submission', question }])
      const submission = freeText(answers.get('submission'))

      return withLock(async () => {
        const { file, state } = await loadPractice(ctx, exec)
        if (state.active === null) throw new Error('there is no active problem; pose one with learn_problem')
        if (state.active.id !== args.problem_id) throw new Error(`the active problem is ${state.active.id}, not ${JSON.stringify(args.problem_id)}`)

        state.active.submissions.push(submission)
        state.updatedAt = now()
        await writeJson(file, state)

        return { problem_id: state.active.id, attempt: state.active.submissions.length, submission }
      })
    },
  }))

  ctx.tools.register(defineLhTool({
    name: 'learn_conclude',
    description:
      'End the active practice problem, record the outcome, and reveal the committed solution. After this the pause belongs to the learner: no next problem until they explicitly move on.',
    parameters: {
      problem_id: { type: 'string', required: true, description: 'The active problem id.' },
      outcome: {
        type: 'string',
        required: true,
        enum: ['solved', 'partial', 'dismissed', 'stopped'],
        description: 'solved: the learner produced a correct solution. partial: ended with work still incomplete. dismissed: the learner discarded it. stopped: ended by request.',
      },
      verdict: { type: 'string', description: 'One or two lines on what the work showed, kept in the record.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          problem_id: { type: 'string' },
          outcome: { type: 'string' },
          revealed_solution: { type: 'string' },
          attempts: { type: 'number' },
        },
      },
      render: (_args, value) => renderLines([
        `problem ${value.problem_id} concluded: ${value.outcome} · ${value.attempts} attempt(s)`,
        'revealed solution (the learner sees it verbatim):',
        value.revealed_solution,
        'Now say your closing words and end the turn. Pose another problem only when the learner explicitly moves on.',
      ]),
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('learn_conclude requires a live agent session')
      return withLock(async () => {
        const { file, state } = await loadPractice(ctx, exec)
        if (state.active === null) throw new Error('there is no active problem to conclude')
        if (state.active.id !== args.problem_id) throw new Error(`the active problem is ${state.active.id}, not ${JSON.stringify(args.problem_id)}`)

        const active = state.active
        state.history.push({
          id: active.id,
          statement: active.statement,
          committed_solution: active.committed_solution,
          target: active.target,
          submissions: active.submissions,
          outcome: args.outcome,
          verdict: typeof args.verdict === 'string' ? args.verdict.trim() : '',
          posedAt: active.posedAt,
          concludedAt: now(),
        })
        state.active = null
        state.counts.concluded += 1
        state.updatedAt = now()
        await writeJson(file, state)

        return {
          problem_id: active.id,
          outcome: args.outcome,
          revealed_solution: active.committed_solution,
          attempts: active.submissions.length,
        }
      })
    },
  }))
}

// ─── plugin entry ───────────────────────────────────────────────────────────

/**
 * Register the Learn or Practice toolset for this preset.
 * @param ctx - Cordis context providing tools, questions, and the working directory.
 * @param config - `{ mode: 'teach' | 'practice', language: 'zh' | 'en' }`.
 */
export function apply(ctx, config = {}) {
  const mode = config?.mode ?? 'teach'
  if (!MODES.has(mode)) throw new TypeError(`learnharness: mode must be "teach", "practice" or "host", got ${JSON.stringify(mode)}`)

  // Host row: no tools, no skill. It exists so the client module scanner sees
  // this package as a Loader entry and serves client.js (the Learn page and the
  // answer dock). Preset entries alone are not Loader entries.
  if (mode === 'host') {
    ensureCardRoute(ctx)
    return
  }

  const skill = SKILLS[mode]
  const content = readFileSync(new URL(skill.file, import.meta.url), 'utf8')
  ctx.skills.register({
    name: skill.name,
    description: skill.description,
    whenToUse: skill.whenToUse,
    content,
    source: 'learnharness-dsh',
    rank: 250,
    locator: { kind: 'embedded', mode },
    invocation: { modelInvocable: true, userInvocable: false },
  })

  ensureCardRoute(ctx)
  registerMemoryTools(ctx)
  registerGraphTools(ctx)
  if (mode === 'teach') registerTeachTools(ctx, config)
  else registerPracticeTools(ctx, config)
}