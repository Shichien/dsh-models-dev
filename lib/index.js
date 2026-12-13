/**
 * Host half of dsh-model-autosync.
 *
 * The problem this solves: a third-party gateway's model list changes without
 * telling the harness, so every new model otherwise costs a manual visit to the
 * Models page plus a hand-written entry in `cordis.patch.yml` — and the entry
 * has to name the right protocol, or the route 404s on the first request.
 *
 * The plugin therefore does two things on a schedule the user already keeps:
 * opening the GUI.
 *
 * 1. **Trigger.** `webServer.tapIndex` runs inside every index.html response, so
 *    each page load — a refresh, a new tab, a restart — schedules one sync.
 *    Startup schedules another. Both are coalesced and throttled by
 *    `minIntervalMs`, so a page that reloads five times costs one listing.
 * 2. **Reconcile.** For each gateway group (providers sharing an endpoint host
 *    and credential) it asks the gateway what it serves, then appends only the
 *    ids the config does not know yet, into the route whose protocol matches
 *    the model's family. Existing entries are never rewritten: hand-tuned
 *    context windows, names and reasoning maps survive.
 *
 * The write goes through `configEditor.edit`, which persists to the profile
 * patch and applies it through the normal Loader path, so the Models page and
 * every later request see the new entries without a restart.
 *
 * `GET /model-autosync/status` reports the last run; `?sync=1` forces one now.
 *
 * @module dsh-model-autosync
 */
import {
  analyzeProviders,
  mergeProviderLayers,
  normalizeConfig,
  planSync,
} from './merge.js'
import { loadCatalog } from './catalog.js'

/** Cordis plugin name. */
export const name = 'model-autosync'

/** Services this plugin cannot work without; `credentials` is resolved optionally. */
export const inject = ['llm', 'configEditor', 'webServer']

/** Route serving the last run, and the manual trigger. */
export const ROUTE = '/model-autosync/status'

/** Where the sync reads and writes the model configuration. */
const LLM_PI_AI_ID = 'llm-pi-ai'
const LLM_PI_AI_NAME = '@deepseek-ai/dsh-llm-pi-ai'

/**
 * Wire the plugin into cordis.
 * @param {any} ctx - host plugin context.
 * @param {object} [raw] - `config` from the profile patch.
 */
export function apply(ctx, raw) {
  let config
  try {
    config = normalizeConfig(raw)
  } catch (error) {
    ctx.logger.error('model-autosync: %s', describe(error))
    return
  }
  if (!config.enabled) {
    ctx.logger.info('model-autosync: disabled by config')
    return
  }

  /** Pending coalesced run; one exists at a time. */
  let timer
  /** The in-flight run, so concurrent triggers share it instead of listing twice. */
  let inflight
  /** Epoch ms of the last completed run, for `minIntervalMs`. */
  let lastRunAt = 0
  /** Last outcome, served by the status route. */
  let last = { status: 'idle' }

  /**
   * Schedule one sync after `delayMs`, coalescing with a pending one.
   * @param {string} reason - who asked (startup, page-open, manual).
   * @param {number} delayMs - delay before running.
   */
  function schedule(reason, delayMs) {
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      runSync(reason).catch((error) => {
        last = { status: 'error', reason, error: describe(error), at: new Date().toISOString() }
        ctx.logger.error('model-autosync: %s', describe(error))
      })
    }, delayMs)
    if (typeof timer.unref === 'function') timer.unref()
  }

  /**
   * Run one sync unless a fresh one already ran.
   * @param {string} reason - who asked.
   * @param {{force?: boolean}} [options] - `force` skips the throttle.
   * @returns {Promise<object>} the run outcome.
   */
  async function runSync(reason, options = {}) {
    if (inflight !== undefined) return inflight
    if (!options.force && Date.now() - lastRunAt < config.minIntervalMs) {
      return { status: 'throttled', reason, nextInMs: config.minIntervalMs - (Date.now() - lastRunAt) }
    }
    inflight = performSync(reason, options).finally(() => {
      inflight = undefined
    })
    return inflight
  }

  /**
   * Read the model entry, the effective providers dict, and the inherited layer.
   *
   * `configuration()` reports both layers the Loader composed: `inherited` is
   * what the bundle patches contribute, `override` is what the profile's own
   * patch contributes. Reads use the merge of the two; writes stay on the
   * profile layer so a bundle default never gets copied into the operator's file.
   */
  function readConfiguration() {
    const row = ctx.configEditor.configuration().find((candidate) => {
      const options = candidate.entry?.options
      return options?.name === LLM_PI_AI_NAME || options?.id === LLM_PI_AI_ID
    })
    if (row === undefined) throw new Error(`no ${LLM_PI_AI_NAME} entry in the active profile`)
    const inherited = row.inherited ?? {}
    const current = row.override ?? {}
    return {
      entry: row.entry,
      current,
      inherited,
      providers: mergeProviderLayers(inherited.providers, current.providers),
    }
  }

  /** Resolve one provider's API key without ever logging it. */
  async function resolveKey(apiKeyEnv) {
    if (apiKeyEnv.length === 0) return undefined
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      const hit = await credentials.resolve(apiKeyEnv)
      if (typeof hit?.value === 'string' && hit.value.length > 0) return hit.value
    }
    const ambient = process.env[apiKeyEnv]
    return typeof ambient === 'string' && ambient.length > 0 ? ambient : undefined
  }

  /** Interrogate one gateway through its widest listing route. */
  async function discoverGroup(group, namespace) {
    if (group.probe === undefined) {
      return { group, models: [], error: `gateway ${group.host} exposes no listable protocol` }
    }
    try {
      const apiKey = await resolveKey(group.apiKeyEnv)
      const models = await ctx.llm.discoverModels(
        namespace,
        { api: group.probe.api, baseURL: group.probe.baseURL, apiKey },
        AbortSignal.timeout(config.discoveryTimeoutMs),
      )
      return { group, models }
    } catch (error) {
      return { group, models: [], error: describe(error) }
    }
  }

  /**
   * Append only the planned entries, re-read against the live layer.
   *
   * Runs as the `change` callback of `configEditor.edit`, so the base is
   * whatever the profile holds at write time, not the snapshot taken before the
   * listing. A target provider that exists only in the inherited layer is
   * materialized from that layer first; otherwise the profile keeps no copy of
   * it and a later edit would silently drop it.
   *
   * @param {Record<string, any>} current - profile-layer providers at write time.
   * @param {Record<string, any>} inherited - bundle-layer providers.
   * @param {Array<{provider: string, model: object}>} additions - entries to add.
   * @returns {Record<string, any>} the profile-layer providers to persist.
   */
  function withAdditions(current, inherited, additions) {
    const next = structuredClone(current ?? {})
    for (const { provider, model } of additions) {
      if (next[provider] === undefined) {
        const fallback = inherited?.[provider]
        if (fallback === undefined) continue
        next[provider] = structuredClone(fallback)
      }
      const profile = next[provider]
      if (profile === null || typeof profile !== 'object') continue
      if (!Array.isArray(profile.models)) profile.models = []
      if (profile.models.some((existing) => existing?.id === model.id)) continue
      profile.models.push(model)
    }
    return next
  }

  /**
   * Persist the planned additions, retrying once if the entry was replaced
   * between the listing and the write (a patch reload in another tab does that).
   * @param {Array<{provider: string, model: object}>} additions - entries to add.
   */
  async function persist(additions) {
    if (additions.length === 0) return
    const attempt = async () => {
      const { entry, inherited } = readConfiguration()
      await ctx.configEditor.edit(entry, (current) => ({
        ...current,
        providers: withAdditions(current?.providers, inherited.providers, additions),
      }))
    }
    try {
      await attempt()
    } catch (error) {
      ctx.logger.warn('model-autosync: write rejected (%s), retrying once', describe(error))
      await attempt()
    }
  }

  /**
   * One full reconcile: list, plan, persist.
   * @param {string} reason - who asked.
   * @param {{force?: boolean}} [options] - recorded in the report.
   * @returns {Promise<object>} the run outcome stored for the status route.
   */
  async function performSync(reason, options = {}) {
    const at = new Date().toISOString()
    const { entry, providers } = readConfiguration()
    const namespace = config.settingsNamespace ?? entry?.options?.id ?? LLM_PI_AI_ID
    const groups = analyzeProviders(providers)
    const discoveries = []
    for (const group of groups) discoveries.push(await discoverGroup(group, namespace))

    // The effort catalog is advisory and never fails the run; a failed download
    // only means newly added models fall back to the route's existing shape.
    const catalog = await loadCatalog({
      config,
      logger: ctx.logger,
      signal: AbortSignal.timeout(Math.max(config.discoveryTimeoutMs, 60_000)),
    })
    if (catalog.warning !== undefined) ctx.logger.warn('model-autosync: catalog: %s', catalog.warning)

    const plan = planSync({ providers, groups: discoveries, config, catalog })
    for (const group of plan.report.groups) {
      const added = Object.entries(group.added).flatMap(([target, ids]) => ids.map((id) => `${target}:${id}`))
      if (group.error !== undefined) ctx.logger.warn('model-autosync: %s: %s', group.host, group.error)
      if (added.length > 0) ctx.logger.info('model-autosync: %s: +%s', group.host, added.join(', '))
    }
    for (const skipped of plan.report.skipped) {
      ctx.logger.info('model-autosync: skipped %s (%s)', skipped.id, skipped.reason)
    }

    const summary = {
      status: 'unchanged',
      reason,
      forced: options.force === true,
      at,
      namespace,
      discovered: discoveries.reduce((total, item) => total + (item.models?.length ?? 0), 0),
      added: plan.report.additions.map(({ provider, model }) => ({ provider, id: model.id })),
      skipped: plan.report.skipped,
      errors: discoveries.filter((item) => item.error !== undefined).map((item) => ({ host: item.group.host, error: item.error })),
      groups: plan.report.groups,
      effortSources: plan.report.effortSources,
      catalog: { origin: catalog.origin, models: catalog.index.size, warning: catalog.warning },
      dryRun: config.dryRun,
    }

    lastRunAt = Date.now()
    if (!plan.report.changed) {
      last = summary
      return summary
    }

    if (config.dryRun) {
      summary.status = 'planned'
      ctx.logger.info('model-autosync: dry run — %d model(s) would be added', summary.added.length)
      last = summary
      return summary
    }

    await persist(plan.report.additions)
    summary.status = 'applied'
    last = summary
    ctx.logger.info(
      'model-autosync: applied %d model(s) to %s',
      summary.added.length,
      [...new Set(summary.added.map((row) => row.provider))].join(', '),
    )
    return summary
  }

  /** Answer the status route. */
  function handle(req, res) {
    const rejection = ctx.get('connection')?.requestRejection(req)
    if (rejection !== undefined) {
      res.writeHead(rejection, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' })
      res.end()
      return
    }
    const url = new URL(req.url ?? ROUTE, 'http://localhost')
    const reply = (body) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body, null, 2))
    }
    const sync = url.searchParams.get('sync')
    if (sync === '1' || sync === 'true') {
      runSync('manual', { force: true }).then(reply, (error) => {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: describe(error) }))
      })
      return
    }
    reply({
      config: {
        dryRun: config.dryRun,
        minIntervalMs: config.minIntervalMs,
        syncOnPageOpen: config.syncOnPageOpen,
        syncOnStartup: config.syncOnStartup,
      },
      inflight: inflight !== undefined,
      lastRunAt: lastRunAt === 0 ? null : new Date(lastRunAt).toISOString(),
      last,
    })
  }

  ctx.effect(
    () => ctx.webServer.tapIndex((html) => {
      // The transform must stay pure and fast; the work happens on the next tick.
      if (config.syncOnPageOpen) schedule('page-open', 0)
      return html
    }),
    'model-autosync: page-open trigger',
  )

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: ROUTE, handler: handle }),
    'model-autosync: status route',
  )

  ctx.effect(
    () => () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    },
    'model-autosync: pending timer',
  )

  if (config.syncOnStartup) schedule('startup', config.startupDelayMs)

  ctx.logger.info(
    'model-autosync: ready (dryRun=%s, throttle=%dms, page-open=%s)',
    config.dryRun,
    config.minIntervalMs,
    config.syncOnPageOpen ? 'on' : 'off',
  )
}

/** Render an unknown thrown value as a message. */
function describe(error) {
  return error instanceof Error ? error.message : String(error)
}
