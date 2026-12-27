# slopq

scriptable agent sessions that live in files. drive them from your shell, a script or another agent, with no daemon.

```sh
id=$(slopq new --agent worker)
slopq send "$id" 'fix the failing tests'
slopq wait "$id"     # until the session and its workers finish
slopq last "$id"     # print the latest answer
slopq attach "$id"   # or open it as a chat, ctrl+c detaches
```

By default, tools run as your user with your whole environment and no sandbox. Use at your own risk.

<img width="2557" height="1549" alt="image" src="https://github.com/user-attachments/assets/da859470-b7e4-4c1e-88f3-4ea7d0ad4ddf" />

## why

most agent harnesses are an app that owns the conversation. in slopq, a session is a directory of files, and small commands work on it.

- **sessions are files** - messages and events are NDJSON logs you can read, follow or grep
- **no daemon** - a process runs only while an agent is working, and it keeps going after you close the terminal
- **every step is a command** - nothing needs a terminal UI, and you, your scripts and other agents use the same commands
- **plays well with pipes** - pipe a diff in, get an answer out
- **agents are markdown** - a prompt and a list of tools, override any of them with your own file
- **extensible** - tools, commands and providers are small extensions you can read or replace

## install

needs node `^22.19.0 || >=24.3.0`, bash, and flock.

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

## use

`slopq send <id> --image shot.png "what is wrong here?"` attaches an image to a prompt, and Ctrl+V in `slopq attach` pastes an image or text from the clipboard.

In `slopq attach`, `/help` lists commands.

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
  slopq ls --active | fzf \
    --bind 'enter:become(slopq attach {1})' \
    --bind 'ctrl-r:become(cd {5} && tuicr -w --stdout | slopq send {1})'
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
