# @slopq/anthropic

Extension for [@slopq/cli](https://www.npmjs.com/package/@slopq/cli). Adds Claude Code OAuth billing headers and model version handling to the built-in `anthropic` provider. API-key requests pass through unchanged and work without this package. OAuth requests need this package for the billing headers.

```sh
slopq install @slopq/anthropic
```

## Settings

Set `PI_ANTHROPIC_AUTH_CLAUDE_CODE_VERSION` to a `X.Y.Z` version to pin the Claude Code version sent in the billing header.
