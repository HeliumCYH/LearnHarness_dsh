# Learning harness

Two agent presets that run the LearnHarness method inside DeepSeek Harness, plus the tools they need.

Adapted from [LearnHarness](https://github.com/amosblomqvist/learnharness) (AGPL-3.0-only). See the bundle's `NOTICE` and `LICENSE`.

## What it adds

**Presets** (pick one when starting a session):

- **Learn** — teach. Probe what you already hold, write a minimal dependency plan, then teach one reasoning step at a time with a graded check after every step.
- **Learn — Practice** — drill. Pose problems whose target proposition is inactive, hold the committed solution until you conclude, nudge one rung at a time, and retest every miss in a fresh surface.

**Skills** (loaded by the preset persona, also invocable by name):

- `learning-harness-teach`
- `learning-harness-practice`

**Tools** (scoped to the preset that registers them):

| Tool | Preset | What it does |
| --- | --- | --- |
| `learn_check` | Learn | One graded multiple-choice check through the question card; grades in-process and returns the verdict. Optional confidence and reasoning follow-ups in the same card. |
| `learn_recall` | Learn | Free-text answer, returned together with the committed answer you fixed before asking. |
| `learn_plan` | both | Read or replace the session's dependency plan. Replacing validates the DAG and returns a Markdown outline to show the learner. |
| `learn_graph` | both | Add, find, or list propositions and jointly-entailing reasoning chains. |
| `learn_memory` | both | Read or replace `learning/MEMORY.md`, the distilled state that carries across sessions. |
| `learn_problem` | Practice | Pose one problem and collect the first attempt; the committed solution is stored and hidden. |
| `learn_submit` | Practice | Collect the next attempt on the active problem. |
| `learn_conclude` | Practice | End the problem, record the outcome, reveal the committed solution. |

## Where your data goes

Everything is plain JSON under the session's working directory:

```text
learning/
  MEMORY.md                     distilled cross-session state (read at start, written at boundaries)
  graph.json                    propositions and chains for this workspace
  sessions/<session-id>.json    phase, goal, plan, current node, counts
  practice/<session-id>.json    active problem and history
```

Nothing leaves the machine through this plugin; the model provider still receives whatever the session sends it. Delete `learning/` to start a workspace from scratch.

## Topics and the Learn page

`learn_start` creates or resumes a topic; `learn_topics` lists them. Snapshots live in `learning/topics.json`, so a new session can resume an old lesson's plan and position. The left-rail **Learn** page lists topics with a dependency DAG and recent answers (read-only, polled).

## Limits

- **No live plan map.** The original app draws the plan as an updating diagram. Here `learn_plan` returns a Markdown outline that the agent shows once; position is tracked by the latest `node_id` tagged on a check.
- **Checks block.** A question card waits for the answer; the agent cannot keep teaching while a check is open. That matches the method's step → check rhythm but removes the "collapsed behind a button" reveal.
- **An asynchronous custom card exists.** `learn_check` with `ui: "card"` writes a pending question and returns at once; the card sits above the composer, answers POST to `/api/learnharness/card`, and the next turn reads the verdict with `learn_status`. Pending questions expire after 12 hours; the stock blocking card remains the default. The answer key still travels in the call arguments.
- **No automatic extraction.** Nothing writes the graph but the model, through `learn_graph`. A session that never calls it leaves no graph behind.
- **Single process, best effort.** Writes are atomic per file and serialized inside one process; two Harness processes editing the same workspace graph at once can still lose an update.
- **Adapted, not the original.** Ported mechanics and condensed prompts can change behaviour. The original app remains the reference implementation.

## License

AGPL-3.0-only. This bundle is a derivative work of LearnHarness; the full corresponding source is this directory. See `NOTICE` for the adapted files and the list of changes.