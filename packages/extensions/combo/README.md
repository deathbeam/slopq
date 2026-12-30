# @slopq/combo

Extension for [@slopq/cli](https://www.npmjs.com/package/@slopq/cli). Adds the `combo` provider. A combo model tries its listed models in order and falls back to the next one when a model fails.

```sh
slopq install @slopq/combo
```

## Settings

`combo.models` maps each combo name to a non-empty list of `provider/model[:thinking]` models.
`combo.providers` adds a second login for a provider under another name. Log in with `slopq login anthropic-work`.

```json
{
  "combo": {
    "models": {
      "cheap": ["anthropic/claude-haiku-5-5"],
      "balanced": ["anthropic/claude-sonnet-5-5"],
      "strong": ["anthropic/claude-opus-5-6", "anthropic-work/claude-opus-5-6"]
    },
    "providers": {
      "anthropic-work": "anthropic"
    }
  }
}
```

Use a combo as `combo/<name>` or `combo/<name>:<thinking>`.
