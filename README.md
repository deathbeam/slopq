# slopq

scriptable agent sessions that live in files. drive them from your shell, browser, script or another agent.

```sh
id=$(slopq new --agent worker)
slopq send "$id" 'fix the failing tests'
slopq wait "$id"     # until the session and its workers finish
slopq last "$id"     # print the latest answer
slopq attach "$id"   # open it as a chat in shell
slopq gui "$id"      # open it as a chat in browser
```

| gui | tui |
| --- | --- |
| <img width="2557" height="1493" alt="image" src="https://github.com/user-attachments/assets/001739bb-48f4-4a03-9c48-2c5b4ff2a89c" /> | <img width="2548" height="1479" alt="image" src="https://github.com/user-attachments/assets/155d33cd-c385-4f1d-9525-2c80de1a9682" /> |

## why

unlike most agent harnesses that are apps that own the conversation, slopq session operates directly on files and listens to their changes

- **sessions are files** - messages and events are NDJSON logs you can read, follow or grep
- **no daemon** - a process runs only while an agent is working, and it keeps going after you close the terminal
- **every step is a command** - nothing needs a terminal UI, and you, your scripts and other agents use the same commands
- **plays well with pipes** - pipe a diff in, get an answer out
- **agents are markdown** - a prompt and a list of tools, override any of them with your own file
- **extensible** - tools, commands and providers are small extensions you can read or replace

built on the [pi](https://github.com/earendil-works/pi) libraries for models, the agent loop and the terminal UI.

## install

needs node `^22.19.0 || >=24.3.0`, bash, and flock.

```sh
npm install -g @slopq/cli
slopq install @slopq/{bash,combo,compaction,environment,gui,instructions,plan,skills,title,tui,usage,web,worker}
```

see [packages](#packages) for the full list.

to upgrade, run `npm install -g @slopq/cli` for the CLI first, then `slopq install -u` for packages.

## configure

- `~/.config/slopq/settings.json` - configuration
- `~/.config/slopq/packages` - installed extension packages
- `~/.agents/AGENTS.md`, `$PWD/AGENTS.md` - instructions, need `@slopq/instructions`
- `~/.agents/agents`, `$PWD/.agents/agents` - agent definitions
- `~/.agents/skills`, `$PWD/.agents/skills` - skill definitions, need `@slopq/skills`
- `~/.local/state/slopq` - sessions, images and saved credentials

`XDG_CONFIG_HOME` and `XDG_STATE_HOME` are respected.

```json
{
  "combo": {
    "models": {
      "cheap": [
        "anthropic/claude-haiku-5-5"
      ],
      "balanced": [
        "anthropic/claude-sonnet-5-5"
      ],
      "strong": [
        "anthropic/claude-opus-5-6"
      ]
    }
  },
  "compaction": {
    "model": "combo/cheap:high"
  }
}
```

put that to `settings.json` and then `slopq login anthropic`. the `combo` settings name the model lists that the bundled agents use as `combo/cheap`, `combo/balanced` and `combo/strong`.

`retry` in `settings.json` controls retries of failed model calls: `maxRetries` (3) retries after the first attempt, `baseDelayMs` (2000) starts the backoff, which doubles after each retry, and `maxDelayMs` (60000) caps the backoff.

## use

start a chat:

```sh
slopq attach "$(slopq new --agent orchestrator)"   # in the terminal
slopq gui "$(slopq new --agent orchestrator)"      # in the browser
```

type a message to start. you can send more while the agent works, or close the chat and let it keep going. `/help` in `slopq attach` lists the chat commands.

come back later:

```sh
slopq ls                    # list sessions
slopq ls --watch            # follow the list
slopq search 'login bug'    # find one by its text
slopq attach                # continue the last chat in this directory
slopq gui                   # open the newest session
```

work with a session without opening it:

```sh
slopq send "$id" 'also update the docs'
slopq send "$id" --image shot.png 'what is wrong here?'
slopq interrupt "$id"
slopq edit "$id" --title 'release check' --model combo/strong:high
slopq transcript "$id"      # replay its events, messages and live state
```

ask once, without a session:

```sh
slopq run --agent worker 'explain this project'
```

`slopq --help` lists everything, and `slopq <command> --help` explains one command.

## packages

`slopq install <package>` adds packages to `~/.config/slopq/packages`, and `slopq uninstall <package>` removes them.

- `@slopq/anthropic` - Claude Code OAuth billing and model version handling for the built-in `anthropic` provider
- `@slopq/bash` - `bash` tool with streaming output, truncation and image support
- `@slopq/combo` - `combo` provider that tries models in order, with settings under `combo`
- `@slopq/compaction` - `compact` command and automatic context compaction, with settings under `compaction`
- `@slopq/environment` - `<environment>` system prompt section with cwd, os and date
- `@slopq/gui` - `gui` command and browser UI for viewing and steering a session
- `@slopq/inferhub` - `inferhub` provider with a live model catalog
- `@slopq/instructions` - `AGENTS.md` system prompt section and the `slopq instructions` command
- `@slopq/mistral` - conversation affinity and live models for the built-in `mistral` provider
- `@slopq/opencode` - live models and free model support for the built-in `opencode` provider
- `@slopq/plan` - `plan`, `plan_task`, `plan_update`, `plan_get` and `plan_list` tools, and the `plans` command
- `@slopq/skills` - skills system prompt section, the `skills` command and a bundled `slopq` skill
- `@slopq/title` - automatic titles after the first answer in untitled top-level sessions, with settings under `title`
- `@slopq/tui` - `attach` command and terminal UI for viewing and steering a session
- `@slopq/usage` - `usage` command for per-model tokens and cost, and cache miss notices
- `@slopq/web` - `web_search` and `web_fetch` tools
- `@slopq/worker` - `worker`, `worker_list`, `worker_cancel`, `worker_apply` and `worker_discard` tools, and the available-agents section in the system prompt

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

pick from the sessions that need attention:

```sh
sqp() {
  slopq ls --active | fzf \
    --bind 'enter:become(slopq attach {1})' \
    --bind 'ctrl-r:become(cd {5} && tuicr -w --stdout | slopq send {1})'
}

sqp
```

search sessions and attach to the first match:

```sh
slopq attach "$(slopq search 'failing tests' | cut -f1 | head -n1)"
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

resume killed sessions:

```sh
slopq ls --state killed | cut -f1 | while read -r id; do
  slopq send "$id" 'you were cut off, check what is done and continue' </dev/null
done
```

## extend

see [agents](./packages/cli/agents) and [extension packages](./packages/extensions) for examples.

- agents are markdown files with a prompt and a `tools` list
- an agent file with a blank body overlays the next same-name file in lookup order. Its `tools` are added to the lower agent's tools, and its `model`, `description` and `cacheRetention` override when set.
- a file with a body replaces everything below it.
- extension packages ship `extensions/`, `agents/` and `skills/` directories and are added with `slopq install`
- to use a new tool, add it to an agent's `tools` list

to write your own extension, make a folder with a `package.json` that sets `"type": "module"` and an `extensions/<name>.ts` file that default-exports a registration function:

```json
{
  "name": "my-extension",
  "version": "1.0.0",
  "keywords": ["slopq-package"],
  "type": "module"
}
```

```ts
export default function register(api) {
  api.registerTool({
    name: 'hello',
    description: 'Say hello',
    parameters: { type: 'object', properties: {} },
    async execute() {
      return { content: [{ type: 'text', text: 'hello' }] };
    },
  });
}
```

install it with `slopq install ./my-extension`, then add `hello` to the bundled `worker` agent by creating `.agents/agents/worker.md` in your project with a blank body:

```md
---
tools: [hello]
---
```
