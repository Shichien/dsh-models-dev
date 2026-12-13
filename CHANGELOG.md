# Changelog

## 0.2.0

- Resolve model-specific reasoning efforts from models.dev and OpenRouter, with a local TTL cache and stale-cache fallback.
- Recognize effort-pinned gateway model aliases and expose effort-source counts in the status report.
- Add exact and prefix effort overrides.

## 0.1.0

- Discover gateway models on startup and page open.
- Route newly discovered models to Anthropic, Chat Completions, or Responses providers.
- Append unknown models through DSH's configuration editor without rewriting existing entries.
- Add dry-run mode and a status/manual-sync endpoint.
