<div align="center">

<img src="https://raw.githubusercontent.com/deathbeam/slopq/main/packages/extensions/gui/static/favicon.svg" width="96" alt="slopq logo" />

# slopq

coding agents that run in the background, without a daemon. use them from your shell, terminal, browser or scripts.

</div>

needs Linux and [node](#install):

```sh
npm install -g @slopq/cli
slopq install @slopq/{bash,worker,plan,combo,compaction,web,tui,gui}
slopq install @slopq/{environment,instructions,skills,title,usage}
slopq login openai
```

give an agent some work:

```sh
id=$(slopq new --agent orchestrator --model openai/gpt-6.3-astra:high)
slopq send "$id" 'fix the failing tests'
slopq attach "$id"                          # chat in the terminal
slopq gui "$id"                             # or in the browser
slopq wait "$id" && slopq result "$id"      # or get the answer in a script
```

<p align="center">
  <img src="https://github.com/user-attachments/assets/001739bb-48f4-4a03-9c48-2c5b4ff2a89c" width="49%" alt="slopq browser UI with a session open, showing an orchestrator delegating to reviewers" />
  <img src="https://github.com/user-attachments/assets/155d33cd-c385-4f1d-9525-2c80de1a9682" width="49%" alt="slopq terminal UI showing a session transcript and a table of reviewers" />
</p>

## why

- **no daemon.** each session has its own background process, which exits when the work is done. you can close the terminal while the agent works.
- **sessions are files.** messages and events are plain NDJSON, so `tail`, `grep` and `jq` work on them.
- **every session operation is a command.** scripts, cron jobs and other agents can start, message, fork and wait for sessions.
- **script your own orchestration.** with `--parent`, a session works for another one and reports back to it. you can open or message a worker like any other session. see [the recipe](#recipes), or let the `orchestrator` agent split the work.
- **plans with checks.** a task with a check such as `npm test` can't be completed until an agent has run it and it passed.
- **fallback between models and accounts.** `combo` tries the next model when one fails, or a second subscription to the same provider.
- **minimal core.** everything else is an extension, even `bash`. replace any package or [write your own](#extend).

built on the [pi](https://github.com/earendil-works/pi) libraries for models, the agent loop and the terminal UI.

## install

needs Linux, node `^22.19.0 || >=24.3.0` and flock. `slopq install` needs npm, and the `bash` tool needs bash.

the install commands at the top leave out the provider packages `anthropic`, `inferhub`, `mistral` and `opencode`. run `slopq install @slopq/<name>` for any of them you use. to upgrade, run `npm install -g @slopq/cli` for the CLI first, then `slopq install -u` for packages.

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

save that as `~/.config/slopq/settings.json`. `slopq login openai` signs in with ChatGPT.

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
slopq plans                 # list plans
slopq usage                 # show tokens, cost and speed per model
slopq attach                # continue the last chat in this directory
slopq gui                   # open the newest top-level session from any directory
```

work with a session without opening it:

```sh
slopq send "$id" 'also update the docs'
slopq send "$id" --image shot.png 'what is wrong here?'
slopq cancel "$id"
slopq set "$id" --title 'release check' --model combo/strong:high  # also takes --agent and --cwd
slopq fork "$id"                # start a new session with the same conversation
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

`slopq install <package>` adds a package to `~/.config/slopq/packages`, and `slopq uninstall <package>` removes it. [all packages](https://github.com/deathbeam/slopq/tree/main/packages/extensions) lists the full set, and each package has its own README.

## recipes

make your own orchestrator from a shell script. `new --parent` creates the worker, and `send --parent` asks for the report. each worker's report arrives in the lead session as a message and starts its next turn:

```sh
lead=$(slopq new --agent reviewer)
slopq send "$lead" 'workers will report bugs to you. keep one ranked list of them'
for dir in api web; do
  id=$(slopq new --agent explorer --parent "$lead" --cwd "$dir")
  slopq send "$id" --parent "$lead" 'find bugs in this directory'
done
slopq wait "$lead" && slopq result "$lead"   # also waits for the workers
```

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

with this script, bash commands from agents that set `readOnly: true`, such as `explorer` and `reviewer`, cannot write to the project.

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

use several subscriptions to one provider:

```json
{
  "combo": {
    "providers": { "openai-work": "openai" },
    "models": { "strong": ["openai/gpt-6.3-astra", "openai-work/gpt-6.3-astra"] }
  }
}
```

merge these `combo` settings into your existing `~/.config/slopq/settings.json`, then run `slopq login openai` and `slopq login openai-work`. a combo tries its members in list order and moves on when one fails.

resume killed sessions:

```sh
slopq ls --state killed | cut -f1 | while read -r id; do
  slopq send "$id" 'you were cut off, check what is done and continue' </dev/null
done
```

## extend

- `--agent` takes the name of a markdown agent file with a prompt and optional `tools`, `model`, `cacheRetention` and `readOnly`, as in [agents](https://github.com/deathbeam/slopq/tree/main/packages/extensions/worker/agents)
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
