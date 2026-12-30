# @slopq/title

Extension for [@slopq/cli](https://www.npmjs.com/package/@slopq/cli). Gives an untitled top-level session a short title after its first finished answer. A title you set yourself is kept. The title call stops after 10 seconds. Because it runs before the run ends, a slow provider can delay the end of the first run by that much. A failed call leaves the session untitled and is not retried until `slopq clear`.

```sh
slopq install @slopq/title
```

## Settings

`title.model` sets the model used for title requests. It uses `provider/model[:thinking]` and an omitted thinking suffix means thinking off. It defaults to the session model with thinking off. A wrong value shows a notice and leaves the session untitled. A slow model or a high thinking level can run into the 10 second limit, which leaves the session untitled.

```json
{
  "title": {
    "model": "combo/cheap"
  }
}
```
