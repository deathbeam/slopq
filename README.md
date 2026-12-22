# slopq

tmux for agent sessions. start a conversation from a shell, detach, and the work keeps going. come back to it later from any terminal, script or another agent.

tools run as your user with your whole environment and no sandbox. use at your own risk, or bring your own sandbox.

## why

- **sessions live on disk** - nothing stays running while idle, the next message wakes the session up
- **plays well with pipes** - pipe a diff in, get an answer out
- **same commands for everyone** - you, your scripts and other agents drive sessions the same way
- **agents are markdown** - a prompt and a list of tools, override any of them with your own file
- **extensible** - tools, commands and providers are small extensions you can read or replace

## install

needs linux, node 22.19+ or 24.3+, bash, flock, and ripgrep for file search.

```sh
npm ci && npm link
slopq login openai
```

## use

ask something once:

```sh
git diff | slopq run --model openai/gpt-4.1-mini 'review this diff'
```

keep a session around:

```sh
id=$(slopq new --agent worker --model openai/gpt-4.1-mini)
slopq send "$id" 'fix the failing tests'
slopq attach "$id"   # ctrl+c detaches, /help lists commands
slopq last "$id"     # print the latest answer
```

let an agent plan the work and hand it to others:

```sh
id=$(slopq new --agent orchestrator --model openai/gpt-4.1-mini)
slopq attach "$id"   # type what you want done
```

`slopq --help` lists everything else, and `slopq <command> --help` explains it. your own agents go in `~/.agents/agents`, extensions in `~/.config/slopq/extensions`.
