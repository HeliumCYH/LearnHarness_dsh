# learnharness-dsh

The [LearnHarness](https://github.com/amosblomqvist/learnharness) teaching loop, ported to DeepSeek Harness as a bundle: two presets, two skills, twelve tools, and plain-JSON workspace state.

The method is the point. Its core: measure where understanding actually ends, plan the minimal dependency path to the goal, then teach **one reasoning step at a time**, checking each step before building on it, until the goal feels obviously true rather than merely familiar.

## Install

**From the plugin market** (published as `dsh-learnharness`): install the bundle, then start a new session and pick **Learn** or **Learn — Practice** in the preset selector. The preset is the whole composition: persona, toolset, and skill. Existing sessions keep their old preset.

**From a checkout** (development): install the bundle from this directory with `plugin_manager` or **Plugins → Add plugin**, then run the sync script:

```sh
scripts/sync-to-profile.sh
```

Why: a directory install is a `link:`, and Node resolves the symlink back to this checkout. DSH's runtime package resolution only covers modules inside the profile, so the plugin's `import '@deepseek-ai/dsh-tools'` fails and the preset mounts as broken ("never started"). The script copies the package into the profile so the import resolves; re-run it after editing `index.js` or the patch, and after any plugin-manager install (which re-links).

Requirements: a DSH build that ships `@deepseek-ai/dsh-tool-skill`, `dsh-tool-ask-user`, and `dsh-skill` (the standard Web/Desktop preset does). `engines.dsh` is `>=0.2.2-rc.5`. There is no build step and no runtime dependency; DSH packages resolve from the installation.

### Configuration

Each preset row carries `{ mode, language }`:

- `mode` — `teach` or `practice`; it selects the toolset and the skill. Do not change it to mix toolsets.
- `language` — `zh` (default) or `en`; it localizes the fixed learner-facing strings only (the "I don't know" option, confidence labels, follow-up prompts). The method itself is language-neutral and the agent replies in your language either way.

Edit them in the Agent Preset editor, or in `cordis.patch.yml` before reinstalling.

## What a session looks like

1. You say what you want to understand.
2. The agent probes: a few targeted questions, each with an optional reasoning and confidence line. It reads how you think, not just what you picked.
3. It writes a dependency plan and shows it as an outline. You confirm or ask for changes.
4. Teaching proceeds step by step: a short piece of teaching, then a check. A wrong answer triggers repair before anything is built on it.
5. In **Practice**, it poses problems from the graph, holds its own committed solution, nudges with the smallest hint that unblocks, and only reveals the solution when the problem concludes.

## Custom check card (async)

`learn_check` accepts `ui: "card"`. The call then **returns immediately**: it writes the question, and the card lives in the dock above the composer (`conversation.composer.dock`), polling `/api/learnharness/state?session=…`. Answering POSTs to `/api/learnharness/card`, which grades, records the answer, and asks the conversation for a new turn; the model reads it with `learn_status`. A tool call never waits on a human, so typing, reloading, or disconnecting cannot strand the lesson.

- The card is seeded-shuffled per call id: stable across re-renders, not always the same position.
- Pending questions expire after 12 hours; a second pose is refused while one is pending.
- If the learner types the answer in chat, or no card UI is loaded, `learn_answer` settles the same pending question and returns the verdict.
- Routes are loopback-only, exact-path, JSON, 64 KiB body cap. They carry no credential of their own; do not expose the host beyond loopback.
- **Known limitation:** the answer key travels in the tool-call arguments (the card does not render it). Treat the card as UX, not an anti-cheat boundary.

Try it after a restart in a **Learn** session: *"用 learn_check 出一道题，ui 用 card，带置信度和推理。"*

## Files

```
index.js                     Host plugin: tools + skill registration
cordis.patch.yml             Two preset declarations
skills/learning-harness-teach/SKILL.md
skills/learning-harness-practice/SKILL.md
docs/DETAIL.md               Plugin page: behaviour, data, limits
locale/{en,zh}.json          Display metadata
LICENSE                      AGPL-3.0
NOTICE                       Upstream attribution and change list
```

## Workspace state

The tools write under `<session working directory>/learning/`:

- `topics.json` — topic snapshots (goal, plan, revision, position, recent answers), used to resume a topic in a new session.
- `MEMORY.md` — the cross-session memory: goal, what is held and where the edge is, plan position, what landed, what is shaky, open threads. Read at session start, written at phase boundaries.
- `graph.json` — propositions and reasoning chains, with provenance per session.
- `sessions/<id>.json` — phase (`probe` / `teach`), goal, plan revision, current node, counts.
- `practice/<id>.json` — the active problem, its committed solution, submissions, and history.

## Testing

```bash
node test/host-smoke.mjs     # 24 checks: tools, routes, async card, multi-select, skip, wake-up, topics, memory, graph, practice
node test/client-smoke.mjs   # client registrations: page, dock, toolview
```

Both run with plain Node, no DSH, no model and no browser: the host test boots the plugin against a fake Cordis context in a throwaway directory. This is what a smoke test is for — it catches contract breaks (a renamed tool, a route that stops answering, an answer that leaks its key) in seconds, before a real lesson does.

## License and attribution

**AGPL-3.0-only.** This bundle adapts text from LearnHarness, Copyright (C) LearnHarness contributors, and is therefore a derivative work under the same license. The full source is this directory; if you run a modified version as a network service, AGPL section 13 requires you to offer that source to its users.

`NOTICE` lists every adapted upstream file and every substantive change. No upstream application code is copied — the plugin, presets, and manifests are original.

Not affiliated with or endorsed by the LearnHarness project.
## Releasing

The bundle publishes as a normal npm package; the plugin market indexes it by the `dsh-plugin` keyword.

```sh
npm login
npm version patch        # or minor/major
npm publish
```

Published packages install as real directories inside the profile, so the `import '@deepseek-ai/dsh-tools'` resolution works without the sync script. Directory installs (`link:`) still need it.
