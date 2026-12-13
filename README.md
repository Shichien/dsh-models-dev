# DSH Model Auto Sync

<p align="center">
  <img src="assets/logo.svg" alt="DSH Model Auto Sync logo" width="128" height="128" />
</p>

<p align="center">
  <a href="https://github.com/Shichien/dsh-models-dev/actions/workflows/test.yml"><img alt="Tests" src="https://github.com/Shichien/dsh-models-dev/actions/workflows/test.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/Shichien/dsh-models-dev/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/Shichien/dsh-models-dev?style=flat"></a>
  <a href="https://github.com/Shichien/dsh-models-dev/network/members"><img alt="GitHub forks" src="https://img.shields.io/github/forks/Shichien/dsh-models-dev?style=flat"></a>
  <a href="https://github.com/Shichien/dsh-models-dev/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/github/license/Shichien/dsh-models-dev"></a>
  <a href="https://github.com/Shichien/dsh-models-dev/releases"><img alt="Package version" src="https://img.shields.io/github/package-json/v/Shichien/dsh-models-dev?filename=package.json"></a>
</p>

<p align="center"><a href="https://star-history.com/#Shichien/dsh-models-dev&Date"><img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Shichien/dsh-models-dev&type=Date" width="600"></a></p>

[简体中文](README.zh-CN.md)

A host-side plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) that discovers models exposed by configured gateways, routes new models to the matching API protocol, and fills in model-specific reasoning effort levels.

> New model entries are appended through DSH's configuration editor. Existing entries are left untouched. A fresh install starts in dry-run mode.

## What it does

- Discovers gateway models with the configured provider's `/models` endpoint.
- Routes Claude/Anthropic models to `anthropic-messages`, supported Chinese model families to `openai-completions`, and other models to `openai-responses` by default.
- Resolves reasoning levels in this order: explicit `effortOverrides`, effort-pinned model aliases, models.dev, OpenRouter, then the target route's existing shape.
- Adds only unknown model IDs, deduplicated across routes sharing a gateway.
- Runs after startup and when DSH renders its page, with coalescing and a configurable throttle.
- Reports the last run at `GET /model-autosync/status`; add `?sync=1` to force a run.

Family rules are configurable and model IDs can be pinned or skipped. See [Configuration](#configuration).

## Reasoning catalogs

The gateway `/models` response usually contains IDs and basic metadata, not the reasoning levels a model accepts. The plugin can query two public catalogs:

1. [models.dev](https://models.dev/) `api.json`, using per-model `reasoning_options`.
2. [OpenRouter](https://openrouter.ai/docs/api/api-reference/models/get-models) `/api/v1/models`, using `reasoning.supported_efforts`.

The plugin distills catalog data into a local cache at `<DSH_HOME>/cache/model-autosync/catalog.json` (by default `~/.dsh/cache/model-autosync/catalog.json`). The default TTL is 168 hours. A stale cache is used when downloads fail; if neither source nor cache is available, model discovery continues with the route's existing reasoning shape.

If catalogs disagree about a models.dev ID, the most common effort set across its provider entries wins; ties prefer the larger set. OpenRouter fills IDs not already covered with an equally rich set. `none` maps to DSH's `off: null` option.

For a gateway that publishes one model ID per fixed effort, such as `gemini-4-neon-xhigh`, the plugin uses the catalogued base model and offers only that suffix's level. IDs without catalog data use the route fallback and are shown in the status report's `effortSources` counts.

## Install

Add this repository as a dependency in the DSH profile that owns your plugin bundles, and include `dsh-model-autosync` in that profile's `dsh.profile.bundles` list. For example:

```json
{
  "dependencies": {
    "dsh-model-autosync": "github:Shichien/dsh-models-dev"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-model-autosync"]
    }
  }
}
```

Merge these fields into the existing profile `package.json`; do not replace the rest of the file. The package's `dsh.bundle.patch` metadata registers the default host entry from `cordis.patch.yml` when the bundle loads. Restart DSH after changing dependencies or bundle registration.

The bundled config defaults to `dryRun: true`. Review the status response, then set `dryRun: false` in your profile patch to apply additions. Existing model entries are not changed.

## Configuration

The bundle patch provides safe defaults. Override fields by adding a second `model-autosync` entry to your profile patch:

```yaml
- id: model-autosync
  config:
    dryRun: false
    minIntervalMs: 300000
    effortOverrides:
      gemini-4-hydrogen-tiered-: [high, xhigh]
    catalog:
      enabled: true
      ttlHours: 168
```

| Field | Default | Purpose |
| --- | --- | --- |
| `enabled` | `true` | Disable the plugin without removing the bundle. |
| `dryRun` | `true` | Report planned additions without writing configuration. |
| `syncOnStartup` | `true` | Schedule a sync after startup. |
| `syncOnPageOpen` | `true` | Schedule a sync when the DSH page is rendered. |
| `minIntervalMs` | `60000` | Minimum time between sync runs. |
| `startupDelayMs` | `5000` | Startup delay before syncing. |
| `discoveryTimeoutMs` | `20000` | Timeout per gateway model listing. |
| `settingsNamespace` | Auto | Namespace passed to `llm.discoverModels`; defaults to the `llm-pi-ai` entry ID. |
| `onlyProviders` | All | Limit management to these provider names. |
| `reasoning` | `true` | Whether new reasoning models receive effort settings. |
| `reasoningFor` | Route-derived | Pin an effort map per family, or set a family to `false`. |
| `effortOverrides` | `{}` | Exact model ID or prefix ending in `-` mapped to an array of effort levels. |
| `catalog.enabled` | `true` | Enable public reasoning catalogs. |
| `catalog.ttlHours` | `168` | Catalog cache lifetime. |
| `catalog.modelsDevURL` | models.dev URL | Override the models.dev API URL. |
| `catalog.openrouterURL` | OpenRouter URL | Override the OpenRouter models URL. |
| `catalog.cacheDir` | DSH cache directory | Override the catalog cache directory. |
| `catalog.timeoutMs` | `20000` | Timeout for each catalog request. |
| `families` | See below | Replace family matching substrings. |
| `overrides` | `{}` | Pin a model ID to `anthropic`, `completions`, `responses`, or `skip`. |
| `nonReasoning` | Built-in list | Model ID substrings that should not receive reasoning levels. |
| `includeInput` | `true` | Copy supported `text` and `image` input modalities from discovery. |

Default family matching is case-insensitive substring matching:

| Family | Default match | API |
| --- | --- | --- |
| `anthropic` | `claude`, `anthropic` | `anthropic-messages` |
| `completions` | `qwen`, `qwq`, `deepseek`, `glm`, `chatglm`, `zhipu`, `kimi`, `moonshot`, `minimax`, `abab`, `ernie`, `wenxin`, `doubao`, `seed-`, `hunyuan`, `stepfun`, `step-`, `baichuan`, `internlm`, `yi-`, `01-ai`, `lingyi`, `sensenova`, `qianfan`, `baidu`, `metaso`, `gpt-oss` | `openai-completions` |
| `responses` | Everything else | `openai-responses` |

Example family routing pin (routing overrides currently use exact IDs):

```yaml
overrides:
  gemini-4-hydrogen-tiered-high: responses
effortOverrides:
  gemini-4-hydrogen-tiered-: [high, xhigh]
```

## Status endpoint

```bash
curl -s "http://127.0.0.1:43120/model-autosync/status"
curl -s "http://127.0.0.1:43120/model-autosync/status?sync=1"
```

The report includes discovered and added model IDs, routing groups, gateway errors, `effortSources` (`override`, `alias`, `catalog`, `route`, `non-reasoning`), and catalog cache/source status. The endpoint follows DSH's connection rejection policy; it does not expose API keys.

## Development

Requires Node.js 20 or later. The package has no runtime dependencies.

```bash
npm test
```

The test suite covers routing, provider grouping, idempotent planning, catalog normalization, reasoning precedence, and effort-pinned aliases. For contribution guidelines, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Safety and limitations

- Existing model entries are never rewritten; sync only appends unknown IDs.
- A model is not added to a route that is missing from the provider group.
- Catalogs are advisory. Incorrect or missing upstream metadata can still require a manual `effortOverrides` entry.
- Gateway and catalog failures are reported per source and do not prevent other groups from syncing.
- Credentials are resolved through DSH and are not written to logs or status responses.

## License

MIT. See [LICENSE](LICENSE).

## Localization

- [简体中文说明](README.zh-CN.md)
