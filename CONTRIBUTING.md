# Contributing

Thanks for helping improve DSH Model Auto Sync.

## Before opening a pull request

- Search existing issues and pull requests for related work.
- Keep changes focused and describe the behavior they change.
- Update the README when user-facing configuration or behavior changes.
- Add or update focused tests for behavior changes.
- Run `npm test` locally and include the result in your pull request.
- Do not include credentials, profile files, gateway responses containing secrets, or machine-specific paths.

## Development

Requirements: Node.js 20 or later. There are no runtime dependencies.

```bash
git clone https://github.com/Shichien/dsh-models-dev.git
cd dsh-models-dev
npm test
```

The pure planning and catalog code lives in `lib/`; host integration is in `lib/index.js`. Keep gateway credentials in DSH's credential service and never log them.

## Pull requests

Explain the problem, the chosen behavior, and how you verified it. For a routing change, include representative model IDs and expected target protocols. For reasoning-level changes, explain the metadata source and fallback behavior.
