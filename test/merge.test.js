/**
 * Unit tests for the pure planning half. The host wiring in `lib/index.js` is
 * exercised against a running harness, not here.
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyModel, isReasoningModel } from '../lib/families.js'
import { distillModelsDev, distillOpenRouter, effortMapFromLevels, toWireLevels } from '../lib/catalog.js'
import {
  analyzeProviders,
  buildModelEntry,
  effortAlias,
  mergeProviderLayers,
  normalizeConfig,
  planSync,
  reasoningShape,
  resolveEfforts,
  stableStringify,
} from '../lib/merge.js'

/** The three apig routes from the real profile, trimmed to what the planner reads. */
function apigProviders() {
  return {
    apig: {
      apiKeyEnv: 'APIG_API_KEY',
      api: 'openai-completions',
      baseURL: 'https://oinkie.top/v1',
      models: [
        { id: 'gemini-3-pro-preview', name: 'gemini-3-pro-preview' },
        { id: 'glm-4.6', name: 'GLM-4.6', contextWindow: 200000, reasoningEfforts: { low: 'low', medium: 'high', high: 'high', max: 'max' } },
      ],
    },
    'apig-anthropic': {
      apiKeyEnv: 'APIG_API_KEY',
      api: 'anthropic-messages',
      baseURL: 'https://oinkie.top',
      models: [{ id: 'claude-opus-4-5', name: 'claude-opus-4-5', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } }],
    },
    'apig-responses': {
      apiKeyEnv: 'APIG_API_KEY',
      api: 'openai-responses',
      baseURL: 'https://oinkie.top/v1',
      models: [{ id: 'gpt-5-pro', name: 'gpt-5-pro', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' } }],
    },
  }
}

const listing = [
  { id: 'gemini-3-pro-preview' },
  { id: 'glm-4.6' },
  { id: 'glm-6', name: 'GLM-6', contextWindow: 400000, maxTokens: 128000, inputModalities: ['text', 'image'] },
  { id: 'claude-opus-4-6', name: 'claude-opus-4-6', contextWindow: 300000 },
  { id: 'gpt-5.2', name: 'gpt-5.2', contextWindow: 400000 },
  { id: 'ollama-local', name: 'local 7b' },
]

test('classifyModel routes by family with overrides first', () => {
  const config = normalizeConfig({})
  assert.equal(classifyModel('claude-sonnet-4-5', config), 'anthropic')
  assert.equal(classifyModel('glm-4.6', config), 'completions')
  assert.equal(classifyModel('qwen3-max', config), 'completions')
  assert.equal(classifyModel('gpt-5-pro', config), 'responses')
  assert.equal(classifyModel('gemini-3-pro-preview', config), 'responses')
  const pinned = normalizeConfig({ overrides: { 'gemini-3-pro-preview': 'completions', 'claude-opus-4-6': 'skip' } })
  assert.equal(classifyModel('gemini-3-pro-preview', pinned), 'completions')
  assert.equal(classifyModel('claude-opus-4-6', pinned), 'skip')
})

test('isReasoningModel honours nonReasoning needles', () => {
  const config = normalizeConfig({})
  assert.equal(isReasoningModel('glm-6', config), true)
  assert.equal(isReasoningModel('text-embedding-3-large', config), false)
  assert.equal(isReasoningModel('flux-pro-1.1', config), false)
  const pinned = normalizeConfig({ nonReasoning: ['-preview'] })
  assert.equal(isReasoningModel('gemini-3-pro-preview', pinned), false)
  assert.equal(isReasoningModel('gemini-3-pro', pinned), true)
})

test('analyzeProviders groups one gateway across its three routes', () => {
  const groups = analyzeProviders(apigProviders())
  assert.equal(groups.length, 1)
  const [group] = groups
  assert.equal(group.host, 'oinkie.top')
  assert.deepEqual(group.members.sort(), ['apig', 'apig-anthropic', 'apig-responses'])
  assert.deepEqual(group.targets, { completions: 'apig', anthropic: 'apig-anthropic', responses: 'apig-responses' })
  assert.deepEqual(group.probe, { api: 'openai-completions', baseURL: 'https://oinkie.top/v1' })
})

test('analyzeProviders separates gateways by host and credential', () => {
  const groups = analyzeProviders({
    a: { apiKeyEnv: 'X', api: 'openai-completions', baseURL: 'https://a.example/v1', models: [] },
    b: { apiKeyEnv: 'X', api: 'openai-responses', baseURL: 'https://b.example/v1', models: [] },
    c: { apiKeyEnv: 'Y', api: 'openai-completions', baseURL: 'https://a.example/v1', models: [] },
    d: { api: 'openai-completions', models: [] },
  })
  assert.equal(groups.length, 3)
})

test('planSync appends new ids into the route that matches their family', () => {
  const providers = apigProviders()
  const config = normalizeConfig({})
  const groups = analyzeProviders(providers).map((group) => ({ group, models: listing }))
  const { providers: next, report } = planSync({ providers, groups, config })

  assert.equal(report.changed, true)
  assert.deepEqual(next.apig.models.map((model) => model.id), ['gemini-3-pro-preview', 'glm-4.6', 'glm-6'])
  assert.deepEqual(next['apig-anthropic'].models.map((model) => model.id), ['claude-opus-4-5', 'claude-opus-4-6'])
  assert.deepEqual(next['apig-responses'].models.map((model) => model.id), ['gpt-5-pro', 'gpt-5.2', 'ollama-local'])

  const added = next.apig.models.find((model) => model.id === 'glm-6')
  assert.equal(added.contextWindow, 400000)
  assert.equal(added.maxTokens, 128000)
  assert.deepEqual(added.input, ['text', 'image'])
  // The apig route's own shape wins over the default.
  assert.deepEqual(added.reasoningEfforts, { low: 'low', medium: 'high', high: 'high', max: 'max' })
  assert.deepEqual(next['apig-anthropic'].models.at(-1).reasoningEfforts, { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })
})

test('planSync never rewrites an existing entry', () => {
  const providers = apigProviders()
  providers.apig.models[1] = { id: 'glm-4.6', name: '我的 GLM', contextWindow: 123456, reasoningEfforts: { high: 'high' } }
  const config = normalizeConfig({})
  const groups = analyzeProviders(providers).map((group) => ({ group, models: listing }))
  const { providers: next } = planSync({ providers, groups, config })
  assert.equal(next.apig.models[1].name, '我的 GLM')
  assert.equal(next.apig.models[1].contextWindow, 123456)
  assert.deepEqual(next.apig.models[1].reasoningEfforts, { high: 'high' })
})

test('planSync is idempotent: a second run changes nothing', () => {
  const config = normalizeConfig({})
  const first = planSync({
    providers: apigProviders(),
    groups: analyzeProviders(apigProviders()).map((group) => ({ group, models: listing })),
    config,
  })
  const second = planSync({
    providers: first.providers,
    groups: analyzeProviders(first.providers).map((group) => ({ group, models: listing })),
    config,
  })
  assert.equal(second.report.changed, false)
  assert.equal(stableStringify(first.providers), stableStringify(second.providers))
})

test('planSync reports models whose family has no route on the gateway', () => {
  const providers = {
    solo: { apiKeyEnv: 'K', api: 'openai-responses', baseURL: 'https://solo.example/v1', models: [] },
  }
  const groups = analyzeProviders(providers).map((group) => ({ group, models: [{ id: 'claude-opus-4-6' }] }))
  const { providers: next, report } = planSync({ providers, groups, config: normalizeConfig({}) })
  assert.equal(report.changed, false)
  assert.deepEqual(report.skipped, [{ id: 'claude-opus-4-6', reason: 'gateway solo.example has no anthropic route' }])
  assert.deepEqual(next.solo.models, [])
})

test('planSync skips a gateway that failed to list', () => {
  const providers = apigProviders()
  const groups = analyzeProviders(providers).map((group) => ({ group, models: [], error: 'HTTP 401' }))
  const { report } = planSync({ providers, groups, config: normalizeConfig({}) })
  assert.equal(report.changed, false)
  assert.equal(report.groups[0].error, 'HTTP 401')
})

test('reasoningShape falls back to the family default when the route is empty', () => {
  const config = normalizeConfig({})
  assert.deepEqual(reasoningShape({ models: [] }, 'anthropic', config), { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' })
  assert.deepEqual(reasoningShape({ models: [] }, 'completions', config), { off: null, low: 'low', medium: 'medium', high: 'high', max: 'max' })
  assert.equal(reasoningShape({ models: [] }, 'responses', normalizeConfig({ reasoningFor: { responses: false } })), undefined)
})

test('buildModelEntry omits efforts for non-reasoning models and keeps level order', () => {
  const config = normalizeConfig({})
  const plain = buildModelEntry({ id: 'gpt-4o' }, undefined, config)
  assert.deepEqual(plain, { id: 'gpt-4o', name: 'gpt-4o' })
  const shaped = buildModelEntry({ id: 'x' }, { max: 'max', off: null, low: 'low', high: 'high' }, config)
  assert.deepEqual(Object.keys(shaped.reasoningEfforts), ['off', 'low', 'high', 'max'])
  assert.equal(shaped.reasoningEfforts.off, null)
})

test('mergeProviderLayers lets the profile layer replace a provider wholesale', () => {
  const merged = mergeProviderLayers({ a: { models: [1] }, b: { models: [2] } }, { a: { models: [3] } })
  assert.deepEqual(merged.a.models, [3])
  assert.deepEqual(merged.b.models, [2])
})

test('normalizeConfig validates operator input', () => {
  assert.throws(() => normalizeConfig({ overrides: { x: 'nope' } }), /overrides/)
  assert.throws(() => normalizeConfig({ families: { anthropic: 'claude' } }), /families\.anthropic/)
  assert.throws(() => normalizeConfig({ reasoningFor: { bogus: {} } }), /reasoningFor\.bogus/)
  const defaults = normalizeConfig({})
  assert.equal(defaults.dryRun, false)
  assert.equal(defaults.minIntervalMs, 60000)
  assert.equal(normalizeConfig({ minIntervalMs: -5 }).minIntervalMs, 60000)
})

// ------------------------------------------------------------------
// Effort catalog: the part a gateway listing cannot answer.
// ------------------------------------------------------------------

test('distillModelsDev keeps the level set most republishers agree on', () => {
  const document = {
    google: {
      models: {
        'gemini-4-hydrogen': { id: 'gemini-4-hydrogen', reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }] },
        'gemini-3.1-pro-preview': { id: 'gemini-3.1-pro-preview', reasoning: true, reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high'] }] },
        'text-embedding-3-large': { id: 'text-embedding-3-large' },
      },
    },
    reseller: {
      models: {
        'gemini-4-hydrogen': { id: 'gemini-4-hydrogen', reasoning: true, reasoning_options: [{ type: 'effort', values: ['minimal', 'low'] }] },
      },
    },
  }
  const index = distillModelsDev(document)
  assert.deepEqual(index.get('gemini-4-hydrogen'), { reasoning: true, levels: ['low', 'medium', 'high', 'xhigh'] })
  assert.deepEqual(index.get('gemini-3.1-pro-preview'), { reasoning: true, levels: ['low', 'medium', 'high'] })
  assert.equal(index.has('text-embedding-3-large'), false)
})

test('distillOpenRouter reads supported_efforts and collapses none into off', () => {
  const index = distillOpenRouter({
    data: [
      { id: 'deepseek/deepseek-v4.1-flash-1017', reasoning: { supported_efforts: ['max', 'high', 'low', 'none'] } },
      { id: 'google/gemini-4-hydrogen', reasoning: { supported_efforts: ['xhigh', 'high', 'medium', 'low'] } },
      { id: 'acme/plain', reasoning: null },
    ],
  })
  assert.deepEqual(index.get('deepseek-v4.1-flash-1017'), { reasoning: true, levels: ['off', 'low', 'high', 'max'] })
  assert.deepEqual(index.get('gemini-4-hydrogen'), { reasoning: true, levels: ['low', 'medium', 'high', 'xhigh'] })
  assert.equal(index.has('plain'), false)
})

test('resolveEfforts orders override above catalog above route shape', () => {
  const providers = apigProviders()
  const index = new Map([
    ['claude-opus-4-6', { reasoning: true, levels: ['low', 'medium', 'high'] }],
    ['gemini-3.1-pro-preview', { reasoning: true, levels: ['low', 'medium', 'high'] }],
  ])
  const config = normalizeConfig({ effortOverrides: { 'claude-': ['max'] } })
  const pinned = resolveEfforts('claude-opus-4-6', { config, profile: providers['apig-anthropic'], family: 'anthropic', index })
  assert.deepEqual(pinned, { efforts: { max: 'max' }, source: 'override' })

  const plain = normalizeConfig({})
  const fromCatalog = resolveEfforts('gemini-3.1-pro-preview', { config: plain, profile: providers['apig-responses'], family: 'responses', index })
  assert.deepEqual(fromCatalog, { efforts: { low: 'low', medium: 'medium', high: 'high' }, source: 'catalog' })

  const unknown = resolveEfforts('gpt-5.2', { config: plain, profile: providers['apig-responses'], family: 'responses', index })
  assert.equal(unknown.source, 'route')
  assert.deepEqual(unknown.efforts, { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' })
})

test('planSync offers a model only the levels the catalog publishes', () => {
  const providers = apigProviders()
  const config = normalizeConfig({})
  const groups = analyzeProviders(providers).map((group) => ({ group, models: [{ id: 'gemini-3.1-pro-preview' }] }))
  const catalog = { index: new Map([['gemini-3.1-pro-preview', { reasoning: true, levels: ['low', 'medium', 'high'] }]]), origin: 'test' }
  const { providers: next, report } = planSync({ providers, groups, config, catalog })
  const added = next['apig-responses'].models.at(-1)
  assert.deepEqual(added.reasoningEfforts, { low: 'low', medium: 'medium', high: 'high' })
  assert.equal(report.effortSources.catalog, 1)
})

test('planSync states a non-reasoning verdict when the id rule says so', () => {
  const providers = apigProviders()
  const config = normalizeConfig({ nonReasoning: ['embed'] })
  const groups = analyzeProviders(providers).map((group) => ({ group, models: [{ id: 'text-embedding-3-large' }] }))
  const { providers: next, report } = planSync({ providers, groups, config })
  assert.equal(next['apig-responses'].models.at(-1).reasoningEfforts, false)
  assert.equal(report.effortSources['non-reasoning'], 1)
})

test('toWireLevels and effortMapFromLevels agree with the schema', () => {
  assert.deepEqual(toWireLevels(['MAX', 'none', 'bogus', 'high']), ['off', 'high', 'max'])
  assert.deepEqual(effortMapFromLevels(['off', 'low', 'high']), { off: null, low: 'low', high: 'high' })
  assert.equal(effortMapFromLevels(['off']), undefined)
  assert.deepEqual(effortMapFromLevels(['minimal']), { minimal: 'minimal' })
})

test('normalizeConfig rejects an empty effortOverrides list', () => {
  assert.throws(() => normalizeConfig({ effortOverrides: { x: [] } }), /effortOverrides/)
  assert.deepEqual(normalizeConfig({}).catalog.enabled, true)
  assert.equal(normalizeConfig({ catalog: { ttlHours: 0 } }).catalog.ttlHours, 168)
})


test('effortAlias pins a level-baked gateway id to that one level', () => {
  const index = new Map([
    ['gemini-4-hydrogen', { reasoning: true, levels: ['low', 'medium', 'high', 'xhigh'] }],
  ])
  assert.deepEqual(effortAlias('gemini-4-hydrogen-xhigh', index), { base: 'gemini-4-hydrogen', level: 'xhigh' })
  assert.deepEqual(effortAlias('gemini-4-hydrogen-medium', index), { base: 'gemini-4-hydrogen', level: 'medium' })
  // The base of a namespaced alias is not catalogued, so it stays a plain model.
  assert.equal(effortAlias('gemini-4-hydrogen-tiered-xhigh', index), undefined)
  assert.equal(effortAlias('gemini-4-hydrogen', index), undefined)

  const config = normalizeConfig({})
  const resolved = resolveEfforts('gemini-4-hydrogen-xhigh', {
    config,
    profile: { models: [{ id: 'gpt-5-pro', reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } }] },
    family: 'responses',
    index,
  })
  assert.deepEqual(resolved, { efforts: { xhigh: 'xhigh' }, source: 'alias' })
})
