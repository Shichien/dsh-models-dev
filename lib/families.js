/**
 * Model id → endpoint family.
 *
 * A gateway such as `oinkie.top` exposes one `/models` listing but several
 * wire protocols behind it: Anthropic models only answer `anthropic-messages`,
 * domestic models answer chat completions, and the rest are served over the
 * OpenAI responses API. The listing itself never says which is which, so the
 * family is inferred from the model id and can always be pinned by hand through
 * `overrides`.
 *
 * @module dsh-model-autosync/families
 */

/** Families in the order a discovered model is tested against them. */
export const FAMILIES = ['anthropic', 'completions', 'responses']

/** `api` field → family. Anything else (a protocol this build cannot list) is unmanaged. */
export const FAMILY_OF_API = {
  'anthropic-messages': 'anthropic',
  'openai-completions': 'completions',
  'openai-responses': 'responses',
}

/**
 * Default id substrings per family.
 *
 * `responses` is deliberately empty: it is the fallback, so every id that is
 * neither Anthropic nor domestic lands there (GPT, Grok, Gemini, Codex, …).
 * Longer entries are not more specific — a match anywhere in the id counts, so
 * `openrouter/qwen3-max` is a domestic model and `gpt-oss-120b` is not.
 */
export const DEFAULT_FAMILY_RULES = {
  anthropic: ['claude', 'anthropic'],
  completions: [
    'qwen', 'qwq', 'deepseek', 'glm', 'chatglm', 'zhipu', 'kimi', 'moonshot',
    'minimax', 'abab', 'ernie', 'wenxin', 'doubao', 'seed-', 'hunyuan',
    'stepfun', 'step-', 'baichuan', 'internlm', 'yi-', '01-ai', 'lingyi',
    'sensenova', 'qianfan', 'baidu', 'metaso', 'gpt-oss',
  ],
  responses: [],
}

/**
 * Reasoning level → wire spelling, used when a provider has no existing model
 * to copy a shape from.
 *
 * The keys are pi-ai's thinking levels and the values are what dispatch sends.
 * `off: null` is the declared "no thinking" level; only `off` may be empty.
 */
export const DEFAULT_EFFORTS = {
  anthropic: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
  responses: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
  completions: { off: null, low: 'low', medium: 'medium', high: 'high', max: 'max' },
}

/** Id substrings that name a model with no thinking mode at all. */
export const DEFAULT_NON_REASONING = [
  'embed', 'rerank', 'whisper', 'tts', 'dall-e', 'moderation', 'ocr',
  'clip', 'sd-', 'flux', 'stable-diffusion',
]

/**
 * Decide which endpoint a model belongs to.
 * @param {string} id - model id as the endpoint advertises it.
 * @param {object} config - normalized plugin config (see `normalizeConfig`).
 * @returns {'anthropic' | 'completions' | 'responses' | 'skip'} the family, or
 *   `skip` for an id the operator pinned out of sync.
 */
export function classifyModel(id, config) {
  const pinned = config.overrides?.[id]
  if (pinned !== undefined) return pinned
  const lower = String(id).toLowerCase()
  for (const family of ['anthropic', 'completions']) {
    for (const needle of config.families[family]) {
      if (lower.includes(needle)) return family
    }
  }
  return 'responses'
}

/**
 * Whether the model should get a thinking mode at all.
 * @param {string} id - model id.
 * @param {object} config - normalized plugin config.
 * @returns {boolean} false for embeddings, speech, image and rerank models.
 */
export function isReasoningModel(id, config) {
  if (config.reasoning === false) return false
  const lower = String(id).toLowerCase()
  return !config.nonReasoning.some((needle) => lower.includes(needle))
}
