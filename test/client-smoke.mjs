/**
 * Client smoke test: loads client.js with a fake module loader, a fake React
 * and a fake slot registry, then asserts the registrations the UI depends on.
 *
 *   node test/client-smoke.mjs
 */
import assert from 'node:assert/strict'

let spec
globalThis.window = { __ModuleLoader__: { load: value => { spec = value } } }

await import('../client.js')

const registrations = []
const fakeReact = {
  createElement: (...args) => ({ args }),
  useState: value => [value, () => {}],
  useEffect: () => {},
}

const plugin = spec.factory(name => {
  if (name === 'react') return fakeReact
  throw new Error(`unexpected require: ${name}`)
})

plugin.apply({
  slots: {
    inject: (_name, callback) => callback(),
    register: (options, component) => {
      assert.equal(typeof component, 'function')
      registrations.push(`${options.name}${options.key ? `/${options.key}` : options.id ? `#${options.id}` : ''}`)
      return () => {}
    },
  },
})

const expected = [
  'main/learnharness-learn',
  'sidebar.panellist#learnharness-learn',
  'conversation.composer.dock#learnharness-card',
  'tool.call.toolview/learn_check',
]
for (const entry of expected) {
  assert.ok(registrations.includes(entry), `missing registration: ${entry} (got ${registrations.join(', ')})`)
}
assert.equal(spec.id, 'dsh-learnharness')
assert.deepEqual(plugin.inject, ['slots'])
console.log(`ok  client registers ${registrations.length} surfaces: ${registrations.join(', ')}`)
