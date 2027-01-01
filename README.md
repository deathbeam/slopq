# slopq

a small core for running agent sessions, where everything is an extension. use it from your shell, terminal UI, browser, scripts or other agents.

after [install](#install) and [configure](#configure):

```sh
id=$(slopq new --agent worker)
slopq send "$id" 'fix the failing tests'
slopq wait "$id"     # until the session and its workers finish
slopq result "$id"   # print the latest answer
slopq attach "$id"   # open it as a chat in shell
slopq gui "$id"      # open it as a chat in browser
```

| gui | tui |
| --- | --- |
| <img width="2557" height="1493" alt="image" src="https://github.com/user-attachments/assets/001739bb-48f4-4a03-9c48-2c5b4ff2a89c" /> | <img width="2548" height="1479" alt="image" src="https://github.com/user-attachments/assets/155d33cd-c385-4f1d-9525-2c80de1a9682" /> |

## why

a session is a directory of plain files. messages and events are NDJSON logs you can read, follow or grep. the CLI and both UIs work on those files, so no app or server has to stay open.

- **everything is an extension.** bash, the terminal UI, the browser UI, compaction, `AGENTS.md`, skills and workers are packages you can install, remove or replace.
- **closing a UI does not stop the agent.** you can open the session again with `attach` or `gui` at any time.
- **every session operation is a command.** from any shell, you can `send` to a running session, `wait` for it, read its `result` or `cancel` it.
- **there is no daemon.** each session runs in its own background process, which exits when the work is done.
- **workers are ordinary sessions.** you can open, inspect and steer a worker like any other session.

built on the [pi](https://github.com/earendil-works/pi) libraries for models, the agent loop and the terminal UI.

## install

needs Linux, node `^22.19.0 || >=24.3.0` and flock. `slopq install` needs npm, and the `bash` tool needs bash.

```sh
npm install -g @slopq/cli
slopq install @slopq/{bash,combo,compaction,environment,gui,instructions,plan,skills,title,tui,usage,web,worker}
```

see [packages](#packages) for the full list. to upgrade, run `npm install -g @slopq/cli` for the CLI first, then `slopq install -u` for packages.

extensions load only from installed packages and run with your full user permissions, so install only packages you trust. `bash` commands also run with your full permissions unless `bash.wrapper` is set.

## configure

- `~/.config/slopq/settings.json` - configuration
- `~/.config/slopq/packages` - installed extension packages
- `~/.local/state/slopq` - sessions, images and saved credentials
- `AGENTS.md`, `.agents/agents` and `.agents/skills` - read from git root down to cwd, plus `~/.agents`

```json
{
  "combo": {
    "models": {
      "cheap": ["openai/gpt-6-luna"],
      "balanced": ["openai/gpt-6.2-sol"],
      "strong": ["openai/gpt-6.3-astra"]
    }
  },
  "models": {
    "default": "combo/cheap:high",
    "orchestrator": "combo/strong:high",
    "worker": "combo/cheap:high",
    "explorer": "combo/cheap:low",
    "researcher": "combo/cheap:high",
    "reviewer": "combo/balanced:max"
  },
  "compaction": { "model": "combo/cheap:high" },
  "title": { "model": "combo/cheap:off" }
}
```

save that as `~/.config/slopq/settings.json` and run `slopq login openai` to sign in with ChatGPT.

models use `provider/model[:thinking]`. the thinking level is `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`, and no suffix means `off`.

`models` sets the model per agent, and `models.default` is the fallback. `--model` overrides it. an agent without an entry uses the model in its file, then its parent session's model. shipped agents set no model.

`slopq providers` lists providers and auth status. `slopq login <provider>` uses OAuth when the provider supports it. `slopq login <provider> --api-key` stores an API key instead.

`slopq agents` lists your agents. the CLI only has `default`, a plain assistant with no tools, and packages add the rest.

## use

start a chat:

```sh
slopq attach "$(slopq new --agent orchestrator)"   # in the terminal
slopq gui "$(slopq new --agent orchestrator)"      # in the browser
```

type a message to start. you can send more while the agent works, or close the chat and let it keep going. `/help` lists the chat commands.

come back later:

```sh
slopq ls                    # list sessions
slopq ls --active           # list running, pending, or waiting sessions and unsettled chats
slopq settle "$id"          # hide one until it has new activity
slopq ls --watch            # follow the list
slopq search 'login bug'    # find one by its text
slopq attach                # continue the last chat in this directory
slopq gui                   # open the newest top-level session from any directory
```

work with a session without opening it:

```sh
slopq send "$id" 'also update the docs'
slopq send "$id" --image shot.png 'what is wrong here?'
slopq cancel "$id"
slopq set "$id" --title 'release check' --model combo/strong:high
slopq get "$id"                 # show its state, metadata and last activity
slopq logs "$id"                # print the conversation text
slopq logs "$id" --type message # print only messages as NDJSON
slopq logs "$id" --json         # print events, messages and live state as NDJSON
slopq logs "$id" --watch        # follow new output
slopq rm "$id"                  # delete it and its workers; images and worktrees stay
```

ask once, without a session:

```sh
slopq run --agent worker 'explain this project'
```

`slopq run` answers in the CLI process without saving a session or starting a background process. `slopq --help` lists everything, and `slopq <command> --help` explains one command.

to use slopq from JavaScript, run `npm install @slopq/cli` in your project. save this as an ES module such as `script.mjs`:

```js
import { slopq } from '@slopq/cli';
const id = await slopq.new({ agent: 'worker' });
await slopq.send(id, 'fix the failing tests');
await slopq.wait(id);
console.log((await slopq.result(id)).text);
```

## packages

the CLI includes the agent runtime, built-in model providers and the bundled `default` agent. these packages add the rest. `slopq install <package>` adds a package to `~/.config/slopq/packages`, and `slopq uninstall <package>` removes it.

- `@slopq/anthropic` - Claude Code OAuth billing headers and model version handling for the built-in `anthropic` provider
- `@slopq/bash` - `bash` tool with truncation and image support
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
- `@slopq/web` - `web_search` and `web_fetch` tools, and the `researcher` agent
- `@slopq/worker` - `worker`, `worker_list`, `worker_cancel`, `worker_apply` and `worker_discard` tools, the `orchestrator`, `worker`, `explorer` and `reviewer` agents, and the available-agents section in the system prompt

## recipes

pick from running, pending, or waiting sessions and unsettled chats:

```sh
# enter attaches; ctrl-r reviews the working tree in tuicr and sends it
sqp() {
  slopq ls --active | fzf --delimiter $'\t' \
    --bind 'enter:become(slopq attach {1})' \
    --bind 'ctrl-r:become(cd {5} && tuicr -w --stdout | slopq send {1})'
}
```

search sessions and attach to the first match:

```sh
id=$(slopq search 'failing tests' | cut -f1 | head -n1)
if [ -n "$id" ]; then slopq attach "$id"; fi
```

wrap each bash command with your own script, such as the bubblewrap sandbox in [scripts/sandbox](https://github.com/deathbeam/slopq/blob/main/scripts/sandbox). it is not in the npm package: copy it from this repo to a directory in your `PATH`. it needs `bwrap`.

```json
{ "bash": { "wrapper": ["sandbox"] } }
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
if slopq wait "$id" && answer=$(slopq result "$id"); then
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

- agents are markdown files with a prompt and optional `tools`, `model`, `cacheRetention` and `readOnly`, as in [agents](https://github.com/deathbeam/slopq/tree/main/packages/extensions/worker/agents)
- agent files with the same name merge: `tools` lists add up, and other fields come from the nearest file that sets them
- extension packages need an `extensions/` directory. `agents/` and `skills/` are optional, as in [extension packages](https://github.com/deathbeam/slopq/tree/main/packages/extensions)
- to use a new tool, add it to an agent's `tools` list, or omit `tools` so the agent gets every installed tool

to write your own extension, make a folder with a `package.json` that sets `"type": "module"` and an `extensions/<name>.ts` file that default-exports a registration function:

```json
{ "name": "my-extension", "type": "module" }
```

```ts
export default function register(api) {
  api.registerTool({
    name: 'hello',
    description: 'Say hello',
    parameters: { type: 'object', properties: {} },
    execute: async () => ({ content: [{ type: 'text', text: 'hello' }] }),
  });
}
```

install it with `slopq install ./my-extension`, then add `hello` to the `worker` agent by creating `.agents/agents/worker.md` in your project:

```md
---
tools: [hello]
---
```
