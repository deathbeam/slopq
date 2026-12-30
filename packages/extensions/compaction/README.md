# @slopq/compaction

Extension for [@slopq/cli](https://www.npmjs.com/package/@slopq/cli). Adds automatic context compaction before model calls and the `slopq compact` command. Compaction replaces earlier messages, tool results included, with a summary.

```sh
slopq install @slopq/compaction
```

## Settings

`compaction.model` sets the model used for summary requests. It defaults to the session model. `compaction.threshold` sets when to compact: a fraction up to `1` of the context window or a whole token count. It defaults to `0.9`.

```json
{
  "compaction": {
    "model": "combo/cheap:high",
    "threshold": 0.9
  }
}
```
