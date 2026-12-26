# slopq

tmux for agent sessions. start a conversation from a shell, detach, and the work keeps going. come back to it later from any terminal, script or another agent.

By default, tools run as your user with your whole environment and no sandbox. Use at your own risk.

## why

- **sessions live on disk** - nothing stays running while idle, the next message wakes the session up
- **plays well with pipes** - pipe a diff in, get an answer out
- **same commands for everyone** - you, your scripts and other agents drive sessions the same way
- **agents are markdown** - a prompt and a list of tools, override any of them with your own file
- **extensible** - tools, commands and providers are small extensions you can read or replace

## install

needs linux, node `^22.19.0 || >=24.3.0`, bash, and flock.

```sh
npm install -g slopq
```

to run from a clone instead: `npm ci && npm link`

## configure

- `~/.config/slopq/settings.json` - configuration
- `~/.config/slopq/extensions` - extensions
- `~/.agents/AGENTS.md`, `$PWD/AGENTS.md` - instructions
- `~/.agents/agents`, `$PWD/.agents/agents` - agent definitions
- `~/.agents/skills`, `$PWD/.agents/skills` - skill definitions
- `~/.local/state/slopq` - sessions, images and saved credentials

`XDG_CONFIG_HOME` and `XDG_STATE_HOME` are respected.

```json
{
  "combo": {
    "cheap": [
      "anthropic/claude-haiku-5-5"
    ],
    "balanced": [
      "anthropic/claude-sonnet-5-5"
    ],
    "strong": [
      "anthropic/claude-opus-5-6"
    ]
  },
  "compaction": {
    "model": "combo/cheap:high"
  }
}
```

put that to `settings.json` and then `slopq login anthropic`

every field is optional:

- `bash.wrapper` - command that wraps every bash call
- `combo` - named model lists, used as `combo/<name>`; if a model fails before answering, the next one is tried
- `compaction.model` - model that writes summaries, defaults to the session's model
- `compaction.threshold` - when to compact automatically, as a fraction of the context window (default `0.9`) or a token count
- `retry.maxRetries` - default `3`, `0` turns retries off
- `retry.baseDelayMs`, `retry.maxDelayMs` - first and longest delay between retries, default `2000` and `60000`

## use

```sh
id=$(slopq new --agent worker)
slopq send "$id" 'fix the failing tests'
slopq attach "$id"   # ctrl+c detaches, /help lists commands
slopq last "$id"     # print the latest answer
```

`slopq send "$id" --image shot.png "what is wrong here?"` attaches an image, and Ctrl+V in `slopq attach` pastes an image or text from the clipboard.

`slopq events "$id"` and `slopq messages "$id"` print the event and message logs as raw NDJSON. Both accept `--follow` to keep reading.

`slopq --help` lists everything else, and `slopq <command> --help` explains it.

## recipes

start and attach with an agent:

```sh
sqn() {
  local id
  id=$(slopq new --agent "${1:-orchestrator}") || return
  slopq attach "$id"
}

sqn         # start with the orchestrator
sqn worker  # start with another agent
```

continue the last used session in this directory:

```sh
slopq attach
```

pick from the sessions that need attention:

```sh
sqp() {
  slopq ls --active --cwd . | fzf \
    --bind 'enter:become(slopq attach {1})' \
    --bind 'ctrl-r:become(tuicr -w --stdout | slopq send {1})'
}

sqp
```

wrap each bash command with your own script (like [sandbox](./scripts/sandbox)):

```json
{
  "bash": {
    "wrapper": ["sandbox"]
  }
}
```

one-off questions with pipes:

```sh
git diff | slopq run --agent worker 'review this diff'
git diff --staged | slopq run --agent worker 'write only a commit message' | git commit -F -
```

start work from a script and get told when it is done:

```sh
id=$(slopq new --agent worker) || exit 1
slopq send "$id" 'fix the failing tests' >/dev/null || exit 1
if slopq wait "$id" && answer=$(slopq last "$id"); then
  notify-send 'slopq finished' "$answer"
else
  notify-send 'slopq failed' "see slopq attach $id"
fi
```

## extend

an agent or extension with the same name as a bundled one replaces it. see [agents](./agents) and [extensions](./extensions) for examples.

- agents are markdown files with a prompt and a `tools` list, and a project's own agents win over the ones in your home
- extensions are `.ts` or `.mjs` files that add tools, commands, hooks and providers
- to use a new tool, add it to an agent's `tools` list
