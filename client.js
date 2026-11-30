/**
 * learnharness-dsh client half.
 *
 * The check card lives above the composer (`conversation.composer.dock`) and
 * polls the host for a pending question. Answering POSTs to the host and asks
 * the conversation for a new turn; the tool call itself never blocks. This
 * follows the pause/resume shape of dsh-learnharness (tianweichao,
 * AGPL-3.0); see NOTICE.
 */

window.__ModuleLoader__.load({
  id: 'dsh-learnharness',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect } = React

    /** Client root context, captured in apply so panel actions can reach services. */
    let clientContext = null

    const STATE_PATH = '/api/learnharness/state'
    const ANSWER_PATH = '/api/learnharness/card'
    const FONT = 'inherit'
    const POLL_MS = 2000

    function apiBase() {
      const graph = globalThis.__DSH_BOOT__
      const entries = graph && Array.isArray(graph.entries) ? graph.entries : []
      const row = entries.find(entry => entry && entry.id === 'dsh-learnharness')
      if (row && typeof row.url === 'string') {
        try {
          return new URL(row.url, typeof document === 'undefined' ? undefined : document.baseURI).origin
        } catch {}
      }
      if (typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) return location.origin
      return ''
    }

    /** The workspace navigation service, when this runtime provides one. */
    function uiWorkspace() {
      if (clientContext === null || typeof clientContext.get !== 'function') return undefined
      try {
        return clientContext.get('uiWorkspace')
      } catch {
        return undefined
      }
    }

    async function getState(sessionId) {
      const query = sessionId ? `?session=${encodeURIComponent(sessionId)}` : ''
      const response = await fetch(`${apiBase()}${STATE_PATH}${query}`, { headers: { accept: 'application/json' } })
      if (!response.ok) return null
      const body = await response.json().catch(() => null)
      return body && body.ok === true ? body.state : null
    }

    const button = (label, onClick, opts) => h('button', {
      type: 'button',
      onClick,
      disabled: opts?.disabled === true,
      style: {
        font: FONT,
        fontSize: 13,
        lineHeight: '20px',
        padding: '4px 10px',
        marginRight: 6,
        marginTop: 6,
        borderRadius: 8,
        border: '1px solid rgba(127,127,127,.35)',
        background: opts?.active === true ? 'rgba(77,107,255,.16)' : 'transparent',
        color: 'inherit',
        cursor: opts?.disabled === true ? 'default' : 'pointer',
        opacity: opts?.disabled === true ? 0.5 : 1,
      },
    }, label)

    function PendingCard(props) {
      const { pending, sessionId, onDone } = props
      const multi = pending.multi === true
      const canSkip = pending.canSkip !== false
      const [picks, setPicks] = useState([])
      const [confidence, setConfidence] = useState(50)
      const [thinking, setThinking] = useState('')
      const [state, setState] = useState('idle')
      const [woke, setWoke] = useState(true)
      const [error, setError] = useState('')

      const toggle = label => {
        setState('idle')
        setPicks(current => {
          if (multi) return current.includes(label) ? current.filter(item => item !== label) : [...current, label]
          return current.includes(label) ? [] : [label]
        })
      }

      const send = async body => {
        setState('sending')
        setError('')
        try {
          const response = await fetch(`${apiBase()}${ANSWER_PATH}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              session: sessionId,
              callId: pending.callId,
              ...body,
              ...(pending.askConfidence === true ? { confidence } : {}),
              ...(pending.askReasoning === true ? { thinking } : {}),
            }),
          })
          const body_ = await response.json().catch(() => ({}))
          if (!response.ok || body_.ok !== true) throw new Error(body_.error || `HTTP ${response.status}`)
          setState('sent')
          setWoke(body_.continued === true)
          onDone?.(body_.verdict, body_.continued === true)
        } catch (failure) {
          setState('idle')
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      }

      const submit = () => send({ selected: picks.join(' | '), selectedList: picks })
      const skip = () => send({ selected: '', skipped: true })

      return h('div', {
        style: {
          font: FONT,
          margin: '0 0 8px',
          padding: '12px 14px',
          borderRadius: 12,
          border: '1px solid rgba(77,107,255,.55)',
          background: 'var(--dsw-alias-bg-base, #fff)',
          color: 'inherit',
          boxShadow: '0 6px 20px rgba(0,0,0,.14)',
        },
      },
      h('div', { style: { fontSize: 14, lineHeight: '22px', whiteSpace: 'pre-wrap', marginBottom: 6 } }, pending.question),
      multi ? h('div', { style: { fontSize: 12, opacity: 0.6, marginBottom: 4 } }, '多选：选出所有正确的，选齐再提交') : null,
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        (pending.options ?? []).map(label => button(label, () => toggle(label), {
          active: picks.includes(label),
          disabled: state !== 'idle',
        }))),
      pending.askConfidence === true ? h('label', {
        style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 10, fontSize: 13 },
      },
      h('span', { style: { opacity: 0.7, whiteSpace: 'nowrap' } }, '把握'),
      h('input', {
        type: 'range',
        min: 0,
        max: 100,
        step: 5,
        value: confidence,
        disabled: state !== 'idle',
        onChange: event => setConfidence(Number(event.target.value)),
        style: { flex: 1 },
      }),
      h('span', { style: { width: 36, textAlign: 'right' } }, `${confidence}%`)) : null,
      pending.askReasoning === true ? h('textarea', {
        value: thinking,
        placeholder: '写下你的推理（怎么想的，比选对更重要）',
        disabled: state !== 'idle',
        onChange: event => setThinking(event.target.value),
        rows: 3,
        style: {
          width: '100%',
          boxSizing: 'border-box',
          marginTop: 10,
          font: FONT,
          fontSize: 13,
          lineHeight: '20px',
          padding: '8px 10px',
          borderRadius: 8,
          border: '1px solid rgba(127,127,127,.3)',
          background: 'transparent',
          color: 'inherit',
          resize: 'vertical',
        },
      }) : null,
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 } },
        button(state === 'sent' ? '已提交' : '提交', submit, { disabled: state !== 'idle' || picks.length === 0 }),
        canSkip ? button('跳过', skip, { disabled: state !== 'idle' }) : null,
        state === 'sent' ? h('span', { style: { fontSize: 12, opacity: 0.7 } }, woke ? '等老师反馈' : '已记下；说一句「继续」就接着上') : null,
        error !== '' ? h('span', { style: { fontSize: 12, color: '#d9534f' } }, error) : null))
    }

    function QuestionDock(props) {
      const sessionId = props?.sessionId ?? props?.session?.id ?? null
      const [pending, setPending] = useState(null)
      const [tick, setTick] = useState(0)

      useEffect(() => {
        if (!sessionId) return undefined
        let alive = true
        const poll = async () => {
          const state = await getState(sessionId).catch(() => null)
          if (!alive) return
          setPending(state?.pending ?? null)
        }
        poll()
        const timer = setInterval(poll, POLL_MS)
        return () => { alive = false; clearInterval(timer) }
      }, [sessionId, tick])

      if (pending === null) return null

      return h(PendingCard, {
        pending,
        sessionId,
        // The Host wakes the next turn itself (see continueAfterAnswer); the
        // dock only stops showing the answered question.
        onDone: () => {
          setPending(null)
          setTick(value => value + 1)
        },
      })
    }

    // Transcript history row: card-mode checks show as one line instead of raw
    // arguments. Interactive answering happens in the dock above.
    function CardRow(props) {
      const { phase, block } = props
      let args
      try {
        args = block && typeof block.argsRaw === 'string' ? JSON.parse(block.argsRaw) : undefined
      } catch {
        args = undefined
      }
      if (!args) return null
      if (args.ui !== 'card') {
        return h('div', { style: { font: FONT, fontSize: 13, opacity: 0.7, padding: '2px 0' } },
          `检查 · ${String(args.question ?? '').slice(0, 80)}`)
      }
      if (phase === 'start') {
        return h('div', { style: { font: FONT, fontSize: 13, opacity: 0.7, padding: '2px 0' } }, '检查 · 已出题，在输入框上方作答')
      }
      return h('div', { style: { font: FONT, fontSize: 13, opacity: 0.75, padding: '2px 0' } }, '检查 · 已作答')
    }

    /* ── Learn page: topics, plan DAG, recent answers ─────────────────── */

    const TOPICS_PATH = '/api/learnharness/topics'
    const PANEL_ID = 'learnharness-learn'
    const PHASE_LABEL = { probe: '探针', teach: '教学', practice: '练习' }
    const PHASE_COLOR = { probe: 'rgba(214,163,60,.95)', teach: 'rgba(77,107,255,.95)', practice: 'rgba(58,160,110,.95)' }

    async function getTopics() {
      let response
      try {
        response = await fetch(`${apiBase()}${TOPICS_PATH}`, { headers: { accept: 'application/json' } })
      } catch (failure) {
        return { topics: [], graphs: {}, error: `连不上本机路由：${failure instanceof Error ? failure.message : String(failure)}` }
      }
      if (!response.ok) return { topics: [], graphs: {}, error: `${TOPICS_PATH} 返回 HTTP ${response.status}` }
      const body = await response.json().catch(() => null)
      if (!body || body.ok !== true || !Array.isArray(body.topics)) {
        return { topics: [], graphs: {}, error: `${TOPICS_PATH} 返回了意料之外的格式` }
      }
      return { topics: body.topics, graphs: body.graphs ?? {}, error: '' }
    }

    function LearnIcon({ size = 18, active }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: active ? 2 : 1.6,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        style: { display: 'block' },
      }, [
        h('path', { key: 'a', d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z' }),
        h('path', { key: 'b', d: 'M19 18v3H6.5A2.5 2.5 0 0 1 4 18.5' }),
        h('path', { key: 'c', d: 'M8 7.5h7M8 11h5' }),
      ])
    }

    function DAG({ nodes }) {
      if (!nodes || nodes.length === 0) return h('div', { style: { opacity: 0.6, fontSize: 13 } }, '计划还没画出来。')
      const byDepth = new Map()
      for (const node of nodes) {
        const depth = node.depth ?? 0
        if (!byDepth.has(depth)) byDepth.set(depth, [])
        byDepth.get(depth).push(node)
      }
      const width = 40 + (Math.max(...byDepth.keys()) + 1) * 170
      const height = 30 + Math.max(...[...byDepth.values()].map(list => list.length)) * 56
      const pos = new Map()
      for (const [depth, list] of byDepth) {
        list.forEach((node, index) => pos.set(node.id, { x: 20 + depth * 170, y: 16 + index * 56 }))
      }
      const edges = []
      for (const node of nodes) {
        for (const required of node.requires ?? []) {
          const from = pos.get(required)
          const to = pos.get(node.id)
          if (!from || !to) continue
          edges.push(h('path', {
            key: `${required}->${node.id}`,
            d: `M${from.x + 128} ${from.y + 16} C ${from.x + 150} ${from.y + 16}, ${to.x - 22} ${to.y + 16}, ${to.x} ${to.y + 16}`,
            fill: 'none', stroke: 'rgba(127,127,127,.45)', strokeWidth: 1.2,
          }))
        }
      }
      const boxes = nodes.map(node => {
        const point = pos.get(node.id)
        return h('g', { key: node.id },
          h('rect', {
            x: point.x, y: point.y, width: 128, height: 32, rx: 8,
            fill: 'transparent', stroke: 'rgba(127,127,127,.45)', strokeWidth: 1,
          }),
          h('text', { x: point.x + 8, y: point.y + 21, fontSize: 11, fill: 'currentColor' },
            String(node.title ?? node.id).slice(0, 18)))
      })
      return h('div', { style: { overflowX: 'auto', padding: '4px 0' } },
        h('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': 'dependency plan' },
          [...edges, ...boxes]))
    }

    function TopicRow({ topic, active, onClick, onOpen }) {
      const total = topic.node_count ?? 0
      const touched = topic.touched_nodes ?? 0
      const share = total === 0 ? 0 : Math.min(100, Math.round((touched / total) * 100))
      const answered = topic.answered ?? 0
      const correct = topic.correct ?? 0
      const accuracy = answered === 0 ? null : Math.round((correct / answered) * 100)
      const openable = typeof topic.session_id === 'string' && topic.session_id !== ''
      return h('div', {
        role: 'button',
        tabIndex: 0,
        onClick,
        onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') onClick() },
        style: {
          display: 'block', width: '100%', textAlign: 'left', font: FONT, cursor: 'pointer',
          padding: '10px 12px', marginBottom: 8, borderRadius: 10, color: 'inherit',
          border: `1px solid ${active ? 'rgba(77,107,255,.6)' : 'rgba(127,127,127,.28)'}`,
          background: active ? 'rgba(77,107,255,.08)' : 'transparent',
        },
      },
      h('div', { style: { fontSize: 13, lineHeight: '19px', marginBottom: 6 } }, topic.goal || topic.slug),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 } },
        h('span', {
          style: {
            fontSize: 10, lineHeight: '16px', padding: '0 6px', borderRadius: 999,
            color: PHASE_COLOR[topic.phase] ?? 'inherit',
            border: `1px solid ${PHASE_COLOR[topic.phase] ?? 'rgba(127,127,127,.4)'}`,
          },
        }, PHASE_LABEL[topic.phase] ?? topic.phase),
        h('span', { style: { fontSize: 11, opacity: 0.7 } }, `进度 ${touched}/${total}`),
        accuracy === null ? null : h('span', { style: { fontSize: 11, opacity: 0.7 } }, `正确率 ${accuracy}%`)),
      h('div', {
        style: { height: 4, borderRadius: 999, background: 'rgba(127,127,127,.22)', overflow: 'hidden' },
      }, h('div', { style: { width: `${share}%`, height: '100%', background: 'rgba(77,107,255,.75)' } })),
      h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 6 } },
        `${topic.current_title ? `下一步：${topic.current_title}` : '计划还没画出来'}`),
      h('div', { style: { fontSize: 11, opacity: 0.55, marginTop: 2 } },
        `作答 ${answered}${topic.skipped ? ` · 跳过 ${topic.skipped}` : ''} · ${String(topic.updatedAt ?? '').slice(5, 16).replace('T', ' ')}`),
      h('div', { style: { marginTop: 8 } },
        button(openable ? '继续这一课' : '会话已不在', event => {
          if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          if (openable) onOpen(topic)
        }, { disabled: !openable })))
    }

    function Stat({ value, label }) {
      return h('div', { style: { minWidth: 74 } },
        h('div', { style: { fontSize: 18, lineHeight: '24px', fontWeight: 600 } }, String(value)),
        h('div', { style: { fontSize: 11, opacity: 0.6 } }, label))
    }

    function EmptyState({ onRefresh, detail, onStart }) {
      const step = (index, text) => h('div', { style: { display: 'flex', gap: 8, fontSize: 12.5, lineHeight: '21px', marginTop: 6 } },
        h('span', { style: { opacity: 0.55, width: 14, flex: '0 0 14px' } }, `${index}.`),
        h('span', null, text))
      return h('div', {
        style: {
          border: '1px dashed rgba(127,127,127,.4)', borderRadius: 12, padding: '18px 20px', maxWidth: 560,
        },
      },
      h('div', { style: { fontSize: 14, marginBottom: 4 } }, '还没有学习主题'),
      h('div', { style: { fontSize: 12, opacity: 0.65 } }, '这个面板只读，数据来自工作区的 learning/ 目录。'),
      step(1, '新建会话时选 Learn 预设（或点左栏的 New Session 再选 Learn）。'),
      step(2, '说一句「教我 X」或「我想真正理解 X」——它会先摸底，再画计划。'),
      step(3, '计划、图谱、作答历史会在这里自动出现，每 3 秒刷新一次。'),
      detail ? h('div', { style: { fontSize: 11.5, color: '#d9534f', marginTop: 12, lineHeight: '18px' } }, detail) : null,
      h('div', { style: { display: 'flex', gap: 8, marginTop: 14 } },
        button('开始一课', onStart), button('刷新', onRefresh)))
    }

    const VERDICT_MARK = { correct: '✓', wrong: '✗', dont_know: '？', skipped: '跳', answer: '记' }

    function Graph({ graph }) {
      if (graph === null || (graph.total_propositions ?? 0) === 0) {
        return h('div', { style: { marginTop: 18 } },
          h('div', { style: { fontSize: 11, opacity: 0.6, marginBottom: 8 } }, '知识图谱'),
          h('div', { style: { fontSize: 12, opacity: 0.65 } }, '图谱还空着：agent 还没往上写命题。'))
      }
      return h('div', { style: { marginTop: 18 } },
        h('div', { style: { fontSize: 11, opacity: 0.6, marginBottom: 8 } },
          `知识图谱 · ${graph.total_propositions} 命题 / ${graph.total_chains} 推理链`),
        (graph.propositions ?? []).map(proposition => h('div', {
          key: proposition.id,
          style: { fontSize: 12, lineHeight: '19px', padding: '5px 0', borderTop: '1px solid rgba(127,127,127,.14)' },
        },
        h('span', { style: { fontWeight: 600 } }, proposition.name),
        h('span', { style: { opacity: 0.75 } }, ` — ${proposition.statement}`))),
        (graph.chains ?? []).length === 0 ? null : h('div', { style: { marginTop: 10 } },
          h('div', { style: { fontSize: 11, opacity: 0.6, marginBottom: 6 } }, '推理链'),
          (graph.chains ?? []).map(chain => h('div', {
            key: chain.id,
            style: { fontSize: 12, lineHeight: '19px', opacity: 0.85, padding: '3px 0' },
          }, `${(chain.premises ?? []).join(' + ')} ⇒ ${chain.conclusion}`))))
    }

    function LearnPage() {
      const [topics, setTopics] = useState([])
      const [graphs, setGraphs] = useState({})
      const [pickedKey, setPickedKey] = useState(null)
      const [error, setError] = useState('')
      const [stamp, setStamp] = useState('')
      const [nonce, setNonce] = useState(0)

      useEffect(() => {
        let alive = true
        const tick = async () => {
          const next = await getTopics()
          if (!alive) return
          setTopics(next.topics)
          setGraphs(next.graphs)
          setError(next.error ?? '')
          setStamp(new Date().toTimeString().slice(0, 8))
        }
        tick()
        const timer = setInterval(tick, 3000)
        return () => { alive = false; clearInterval(timer) }
      }, [nonce])

      const refresh = () => setNonce(value => value + 1)

      const openSession = topic => {
        const workspace = uiWorkspace()
        if (!workspace || typeof workspace.openSession !== 'function') {
          setError('这个 DSH 版本没有 uiWorkspace.openSession，跳不回会话')
          return
        }
        try {
          workspace.openSession(topic.session_id)
          setError('')
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      }

      const startLesson = () => {
        const workspace = uiWorkspace()
        if (!workspace || typeof workspace.startSession !== 'function') {
          setError('这个 DSH 版本没有 uiWorkspace.startSession，新建不了 Learn 会话')
          return
        }
        try {
          workspace.startSession(undefined, { agentPreset: 'learn' })
          setError('')
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      }
      const keyOf = topic => `${topic.root}:${topic.slug}`
      const current = topics.find(topic => keyOf(topic) === pickedKey) ?? topics[0] ?? null
      const graph = current === null ? null : (graphs[current.root] ?? null)
      const history = current === null
        ? []
        : (current.history ?? []).length > 0 ? current.history : (current.recent ?? [])

      const answered = topics.reduce((sum, topic) => sum + (topic.answered ?? 0), 0)
      const correct = topics.reduce((sum, topic) => sum + (topic.correct ?? 0), 0)
      const nodes = topics.reduce((sum, topic) => sum + (topic.node_count ?? 0), 0)
      const propositions = Object.values(graphs).reduce((sum, item) => sum + (item?.total_propositions ?? 0), 0)

      const header = h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 2 } },
        h('div', { style: { fontSize: 18, fontWeight: 600 } }, '学习'),
        h('div', { style: { fontSize: 11, opacity: 0.5 } }, stamp === '' ? '' : `更新于 ${stamp}`),
        h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 8 } },
          button('开始一课', startLesson),
          button('刷新', refresh)))

      const stats = h('div', {
        style: {
          display: 'flex', gap: 26, padding: '10px 14px', marginBottom: 18, borderRadius: 12,
          border: '1px solid rgba(127,127,127,.22)', background: 'rgba(127,127,127,.05)',
        },
      },
      h(Stat, { value: topics.length, label: '主题' }),
      h(Stat, { value: nodes, label: '计划节点' }),
      h(Stat, { value: answered, label: '已作答' }),
      h(Stat, { value: answered === 0 ? '—' : `${Math.round((correct / answered) * 100)}%`, label: '正确率' }),
      h(Stat, { value: propositions, label: '图谱命题' }))

      const list = h('div', { style: { display: 'flex', flexDirection: 'column' } },
        topics.map(topic => h(TopicRow, {
          key: keyOf(topic),
          topic,
          active: current !== null && keyOf(topic) === keyOf(current),
          onClick: () => setPickedKey(keyOf(topic)),
          onOpen: openSession,
        })))

      const detail = current === null ? null : h('div', null,
        h('div', { style: { fontSize: 14, lineHeight: '24px', marginBottom: 6 } }, current.goal || current.slug),
        h('div', { style: { fontSize: 11, opacity: 0.6, marginBottom: 14 } },
          `${PHASE_LABEL[current.phase] ?? current.phase} · 当前节点 ${current.current_title || current.current || '—'} · 路径 ${current.root}`),
        h(DAG, { nodes: current.nodes }),
        h(Graph, { graph }),
        history.length === 0 ? null : h('div', { style: { marginTop: 18 } },
          h('div', { style: { fontSize: 11, opacity: 0.6, marginBottom: 8 } }, `作答历史 · 最近 ${history.length} 次`),
          history.slice().reverse().map((entry, index) => h('div', {
            key: String(index),
            title: [entry.thinking, entry.confidence === null || entry.confidence === undefined ? '' : `把握 ${entry.confidence}%`].filter(Boolean).join(' · '),
            style: { fontSize: 12, lineHeight: '20px', padding: '6px 0', borderTop: '1px solid rgba(127,127,127,.18)' },
          }, `${VERDICT_MARK[entry.verdict] ?? '·'} ${String(entry.question ?? '').slice(0, 70)}${entry.selected ? ` — ${entry.selected}` : ''}`))))

      const body = topics.length === 0
        ? h(EmptyState, { onRefresh: refresh, detail: error, onStart: startLesson })
        : h('div', null, stats,
          h('div', { style: { display: 'grid', gridTemplateColumns: '280px 1fr', gap: 24, alignItems: 'start' } },
            list, detail))

      return h('div', { style: { font: FONT, padding: '24px 28px', maxWidth: 980, margin: '0 auto', color: 'inherit' } },
        header,
        h('div', { style: { fontSize: 12, opacity: 0.6, marginBottom: 16 } }, '这个工作区里的学习主题、依赖计划、知识图谱与作答历史。'),
        error !== '' ? h('div', { style: { fontSize: 12, color: '#d9534f', marginBottom: 10 } }, `取不到学习数据：${error}`) : null,
        body)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        clientContext = ctx
        const ok = []
        const errors = []
        const register = (label, run) => {
          try {
            run()
            ok.push(label)
          } catch (error) {
            errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
            console.error(`[learnharness] ${label} registration failed:`, error)
          }
        }

        // Answer surfaces first: a broken page must not take the card with it.
        register('composer.dock', () => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'learnharness-card',
          order: 5,
        }, QuestionDock)))

        register('toolview', () => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview',
          key: 'learn_check',
        }, CardRow)))

        register('main', () => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, LearnPage)))

        register('sidebar.panellist', () => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 20,
          label: () => '学习',
        }, LearnIcon)))

        globalThis.__learnharness = { ok, errors, panel: PANEL_ID, at: new Date().toISOString() }
        if (errors.length > 0) console.error('[learnharness] registration errors:', errors)
      },
    }
  },
})