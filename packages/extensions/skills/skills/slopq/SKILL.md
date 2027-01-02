---
name: slopq
description: slopq is the harness running this session. Use to recall something from an earlier session or from before compaction, to delegate when you have no delegation tool, to drive sessions from a shell, to answer questions about slopq, or to configure or extend it with an agent, skill, extension or provider.
---

# slopq

Each session is a conversation saved on disk, including this one and its workers; one-off `slopq run` saves no session and has no `SLOPQ_SESSION`. The `slopq` CLI reads and drives them. `slopq --help` lists the commands and `slopq <command> --help` explains one.

## Recall

Recall when the user refers to earlier work, when you need the reason behind a past decision, or when a compaction summary lacks a detail. Compaction only shortens what the model sees: the full messages stay on disk until someone runs `slopq clear`.

1. Find the session. Search matches one literal phrase in folders, titles, prompts and answers, not in tool output. Drop `--cwd` to search every directory. If nothing fits, try other words the conversation would have used.

   ```sh
   slopq search 'flock' --cwd "$PWD" | head
   ```

2. Extract the conversation text. Raw `slopq logs --json` output includes tool results and images and can reach many megabytes, so use the default text mode. Use `$SLOPQ_SESSION` as the ID for this session, so a detail lost to compaction needs no search; for an earlier session, fill in the ID from step 1.

   ```sh
   id='<ID from step 1>'
   slopq logs "$id" > "/tmp/$id.txt"
   wc -c "/tmp/$id.txt"
   ```

   Default output leaves out commands and their output. When the answer is there, search the NDJSON message updates and print only the text around each match:

   ```sh
   id='<ID from step 1>'
   slopq logs "$id" --type message | grep -o '.\{0,150\}flock.\{0,150\}' | head
   ```

3. Under about 30 KB, read the file. Above that, let a cheaper model read it so that only the answer enters your context. Above about 1 MB, first narrow the file with `grep`, because it may not fit that model either:

   ```sh
   id='<ID from step 1>'
   slopq run --agent explorer 'Answer only from the piped transcript and quote the messages you rely on: why was the daemon rejected?' < "/tmp/$id.txt"
   ```

   If no model is configured, pass `--model` with one from `slopq models`. If `slopq run` fails, narrow the file with `grep` and read that part yourself.

Recall is done when a quoted message supports the answer. A transcript shows what was true then, so check the current files before you act on it.

## Sessions from a shell

Apart from delegation, start, send to, change, cancel, clear or delete sessions from the shell only when the user asks. `slopq rm <id...>` deletes each session and all its workers; stored images and isolated worker worktrees stay on disk.

## Delegate

If you have a delegation tool, use it. With only bash, start the worker from the shell:

```sh
slopq agents
id=$(slopq new --agent explorer --parent "$SLOPQ_SESSION")
slopq send "$id" --parent "$SLOPQ_SESSION" < brief.md
echo "$id"
```

`new --parent` creates a worker of this session and prints its ID. `send --parent` hands the worker a task and requests a report. The report arrives in this session as a message and starts the next turn. A plain `send` is a direct message and never returns a report. A worker can start its own workers the same way, and reports to its parent only after those workers finish.

- Make the brief self-contained, because the worker does not see this conversation.
- In a separate command after sending, run `slopq ls --parent "$SLOPQ_SESSION"` and check that the worker is listed and its state. `running`, `waiting` or `idle` is fine, because a quick worker may already be done; end the turn without polling or sleeping, because the report starts the next turn. For `error`, read the cause with `slopq result`.
- If the worker is missing, `killed`, or still `pending` after a few seconds, bash runs in a sandbox that discards sessions or stops their processes, and no report will come: do the work yourself and tell the user.
- Send follow-ups to the same ID with `--parent` again.
- Give workers that edit files in parallel separate directories with `--cwd`.
- Check a report against the files before relying on it.

## Extend

Pick the first that does the job:

1. **Instructions that always apply:** `AGENTS.md`, read only when `@slopq/instructions` is installed.
2. **A process or reference needed only sometimes:** a skill, `.agents/skills/<name>/SKILL.md`.
3. **A role with its own prompt, model or tools:** an agent, `.agents/agents/<name>.md`. A file named after an existing agent merges with it: `tools` add up, other fields override.
4. **A tool, command, provider, hook or system prompt section:** an extension package. Follow "extend" in the README, and copy the installed package closest to what you need.

The first three work in a project or in `~/.agents`, and packages can ship skills and agents too. Extensions load only from installed packages, never from `.agents`. An agent gets a new tool when its `tools` list names it, or when it has no `tools` list.

Try an extension in a scratch config, which starts without the user's settings and packages:

```sh
export XDG_CONFIG_HOME=$(mktemp -d)
slopq install ./my-extension
slopq prompt --agent worker
```

Sessions, saved credentials and `.agents` files stay shared.

The system prompt is built once, when a session is created, and changes only when someone switches the agent or working directory with `slopq set --agent` or `slopq set --cwd`. Changes to prompts, agents or skills otherwise need a new session.

## Docs

Read the live sources before answering or writing code. `realpath "$(command -v slopq)"` prints a file in `bin/` inside `@slopq/cli`.

- **Install, settings, login, models, packages and recipes:** the `README.md` of `@slopq/cli`. In a source checkout it is at the repository root.
- **Extension API:** the doc comments in `src/extensions`, `src/api` and `src/index` of `@slopq/cli`, as `.d.ts` when installed from npm and `.ts` in a source checkout.
- **Examples and package settings:** the README and source of each installed package, in the same `node_modules` directory as this skill's package.
