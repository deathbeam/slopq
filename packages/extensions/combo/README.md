# @slopq/combo

Extension for [@slopq/cli](https://www.npmjs.com/package/@slopq/cli). Adds the `combo` provider. A combo model tries its listed models in order and falls back to the next one when a model fails.

```sh
slopq install @slopq/combo
```

## Settings

`combo.models` maps each combo name to a non-empty list of `provider/model[:thinking]` models. A combo tries its members in list order. A member that fails moves to the back of the list for 60 seconds in the running session process. The next run starts at the top of the list again.

`combo.providers` maps an alias ID to an existing provider. The alias has its own stored credential, so one provider can be used with several subscriptions. Log in to both the provider and the alias:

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

```sh
slopq login anthropic
slopq login anthropic-work
```

Use a combo as `combo/<name>` or `combo/<name>:<thinking>`.
