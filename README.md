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
npm ci && npm link
```


## configure

- `~/.config/slopq/settings.json` - configuration
- `~/.config/slopq/extensions` - extensions
- `~/.agents/AGENTS.md`, `$PWD/AGENTS.md` - instructions 
- `~/.agents/agents`, `$PWD/.agents/agents` - agent definitions
- `~/.agents/skills`, `$PWD/.agents/skills` - skill definitions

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

```sh
id=$(slopq new --agent worker)
slopq send "$id" 'fix the failing tests'
slopq attach "$id"   # ctrl+c detaches, /help lists commands
slopq last "$id"     # print the latest answer
```

`slopq --help` lists everything else, and `slopq <command> --help` explains it.

## recipes

start and attach, with or without a first prompt:

```sh
sqn() {
  id=$(slopq new --agent orchestrator) || return
  [ $# -eq 0 ] || slopq send "$id" "$*" >/dev/null || return
  slopq attach "$id"
}

sqn                          # start and attach
sqn 'fix the failing tests'  # start with a prompt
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

