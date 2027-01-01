# @slopq/gui

Extension for [@slopq/cli](https://www.npmjs.com/package/@slopq/cli). Adds the `gui` command, a local browser interface for viewing and steering sessions.

```sh
slopq install @slopq/gui
slopq gui [id]
```

The server listens only on `127.0.0.1`, on port 1337 (or another free port if 1337 is busy), with a new token on every start. Use `--no-open` to print the URL without opening a browser.
