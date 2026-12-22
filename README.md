# slopq

Run one prompt or keep a model conversation on disk. Send prompts from scripts, watch sessions
in other terminals, and detach without stopping the runner.

## Install and setup

Requires Linux, Node.js `^22.19.0 || >=24.3.0`, npm, and a local filesystem. Detached sessions
need `/proc` and `flock` from util-linux. The `bash` tool needs `/bin/bash`.

```sh
npm ci
npm link
```

Rerun `npm link` to refresh a link. It runs `bin/slopq.ts` directly. Install a packed release
with `npm install -g ./slopq-0.1.0.tgz`, or in a project with `npm install ./slopq-0.1.0.tgz`.

Choose `provider/model` from `@earendil-works/pi-ai` or a trusted extension. Credentials come from the
runner environment. The provider sees prompts and tool results and may charge for calls. There is no default model.

```sh
export SLOPQ_MODEL=openai/gpt-4.1-mini
slopq run 'Explain what git diff --cached shows.'
git diff | slopq run 'Review this'
printf '%s\n' 'Suggest a title for a guide to git diff.' | slopq run
```

Thinking levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.
You can use `new` and `exec` without a model. To send prompts, select a model when creating the session.

## Workflow

```sh
id=$(slopq new --cwd .)
slopq send "$id" 'Draft a release checklist.'
slopq attach "$id"  # Optional. Press Ctrl+C to detach.
slopq wait "$id"
slopq last "$id"
```

`attach` is interactive when stdin and stdout are terminals: Enter sends, Ctrl+J inserts a newline,
Ctrl+O toggles tool and worker details, Ctrl+C detaches, and Ctrl+D detaches when the editor is empty.
Detaching keeps the runner. Otherwise `attach` prints plain text and follows until stdin closes. Only
terminal input sends prompts, one per line. Use `slopq attach "$id" </dev/null` for a plain replay.

## Commands

Run `slopq --help` or `slopq -h` to list commands. Run `slopq help COMMAND` or
`slopq COMMAND --help` to show help for one command.

Options for `new` and `run`: `--agent name` (default: `default`), `--model provider/model` (overrides
agent model and `SLOPQ_MODEL`), `--thinking level` (overrides agent thinking and `SLOPQ_THINKING`),
`--cwd path`, repeatable `--dir path`. Paths must exist. `--dir` adds directory references only. It does
not load agents, `AGENTS.md`, or skills into the prompt. It does not restrict file access. The inventory
commands accept optional `--cwd path` and default to the current directory.

- `slopq new [--agent name] [options]` creates a session and prints its ID.
- `slopq ls [--cwd path] [--state state]... [--parent id]` lists sessions. Each row has ID, agent,
  status, age, cwd, and the first 80 characters of the initial prompt. Status is `running`, `pending`
  (idle with queued prompts), `waiting` (idle with a running or pending direct worker), `idle`, or
  `error` (a failed run or a crashed runner). `--cwd` matches sessions in exactly that directory,
  including a deleted directory by its path. Repeat `--state` to match any of those states.
  `--parent` matches direct workers only. Filters combine with AND. With no filters, `ls` lists every
  session. With no matches, it prints nothing and exits 0.
  When stdout is a terminal, `ls` groups matching sessions under any visible parent and prefixes
  child IDs with `├─`, `└─`, and `│`. A session whose parent is missing or filtered out appears as
  a root. Roots and sibling subtrees sort by the newest visible descendant activity, newest first,
  and columns align with spaces. When piped, `ls` prints flat headerless TSV in newest-activity-first
  order with no tree prefixes.
- `slopq agents [--cwd path]` prints effective agents, sorted by ID. Each line contains the ID and path.
  In a terminal, the ID column is padded to the widest ID plus two spaces, and the home directory prefix
  in the path is shortened to `~`. When piped, each line is the ID, a tab, and the full path.
- `slopq skills [--cwd path]` prints effective skills, sorted by ID, in the same format as `agents`.
- `slopq instructions [--cwd path]` prints the path of each `AGENTS.md` file that contributes to the
  prompt, one per line, in prompt order. In a terminal, the home directory prefix in each path is
  shortened to `~`; when piped, each path is full.
- `slopq exec ID -- CMD [args...]` runs `CMD` in the session directory with your environment and terminal streams,
  passing through the exit status. The `--` separator is required. Arguments after it pass to `CMD` unchanged,
  including `--help` and `--`. It does not use model tools or interpret shell syntax.
- `slopq run [text] [--agent name] [options]` prints only the final answer and saves no session. It reads
  stdin whenever stdin is not a terminal. When both text and nonblank piped input exist, it sends the text,
  a blank line, then the piped input. Use `</dev/null` in loops or when there is no input, so `run` does not
  wait for input or consume the loop's.
- `slopq send ID [text]` reads stdin if you omit `text`, ignores blank input, and prints a request ID.
  It starts an idle runner or steers an active one without cancelling the current tool.
- `slopq wait ID` waits for idle and succeeds silently, including for a new or cleared session.
- `slopq last ID` prints the latest final answer. It fails if the session is busy or has no successful
  final answer. Neither `wait` nor `last` waits for child sessions.
- `slopq events ID [--follow]` prints raw newline-delimited JSON in sequence order. A `user` event with
  `requestId` confirms the prompt was saved, not that the model answered. `--follow` keeps reading.
- `slopq attach ID` opens the viewer and sends typed prompts when interactive. See Workflow for modes.
- `slopq interrupt ID` requests cancellation of the active run only. Pending prompts survive.
  Interrupt a worker by its own ID.
- `slopq clear ID` resets model history only when idle with an empty queue. It keeps settings and the event log
  and resets the `ls` subject.
- `slopq rm ID...` deletes each session and all its workers. Deletion cannot be undone. Interrupt a busy
  session first; `rm` refuses if any session in the tree is busy. It handles IDs in order and stops at
  the first error.

## State, agents, and extensions

Sessions live under `$XDG_STATE_HOME/slopq/sessions/ID` or `~/.local/state/slopq/sessions/ID`.
Session files are plaintext and can contain secrets. Check `slopq events ID` and `runner.log` for errors.
After a crash, check what tools already did before retrying.

Project agents and `AGENTS.md` load automatically without a prompt. A project agent can select `bash`,
which runs unsandboxed commands as your user. `slopq agents --cwd path`, `slopq skills --cwd path`, and
`slopq instructions --cwd path` show which files slopq would load. Open those files before running slopq
there.

Agents resolve in this order:

1. `.agents/agents/NAME.md` in the project, from the nearest directory up to the Git root. Outside Git,
   slopq checks cwd only. The nearest project directory wins.
2. `~/.agents/agents/NAME.md`.
3. Bundled agents.

The first file found wins. A malformed nearer file hides lower-priority copies. Each agent file sets the
system prompt. Optional YAML frontmatter supports `name` (must match `NAME`), `description`, `model`,
`thinking`, and `tools` (default `[]`).

After the agent prompt, slopq adds `~/.agents/AGENTS.md` and project `AGENTS.md` files from the Git
root down to cwd. Outside Git, slopq checks cwd only. Nearer project files take precedence over more general
project files and global instructions. `AGENTS.md` files supplement the agent without overriding it.
slopq saves the composed system prompt at session creation, so later edits to agents, `AGENTS.md`, or
skills affect only new sessions, `slopq run`, and new delegated children. Restarting a session keeps its
saved prompt.

Skills are `.agents/skills/ID/SKILL.md` in the same project directories and `~/.agents/skills`. The
nearest file for an ID wins, and a malformed nearer file masks lower-priority copies. A skill needs
frontmatter with `name` matching `ID` and a nonempty `description`. An agent with at least one tool gets
available agent and skill lists when entries exist. These lists contain metadata only, never agent or
skill bodies. An agent needs a tool that can read files to use a skill, and a tool that can delegate to
use agents. Skills grant no tools or permissions.

An agent with a nonempty `description` can be delegated to, except for the current agent. `worker` is the
fallback target and does not need a description. The bundled `delegate` tool starts a new worker without
`id`. With the `id` of an earlier worker it continues that worker, or steers it while it runs. A worker
cannot delegate, so the bundled tool allows one level. Extensions can use the session API to build other
schemes: a worker reports once at the end of each run that included a prompt from its parent, without
waiting for its own workers.

Executable extensions load only from the bundled set and `$XDG_CONFIG_HOME/slopq/extensions` or
`~/.config/slopq/extensions`. slopq never loads executable extensions from the project.
`extensions/NAME.ts` or `.mjs` registers tools, providers, and hooks. `.ts` takes precedence over `.mjs`.
User files override bundled files by basename.

**Install only trusted extensions.** Extensions have your privileges and environment, including provider
credentials. `run` and detached runners load them. `new`, session observers, and the `attach` viewer do not.
The packaged `default` agent has no tools. **There is no shell sandbox.** The `worker` agent's `bash` tool
runs arbitrary commands as your user without approval, and `orchestrator` can delegate to agents with the
same access. Use an external sandbox such as `bwrap` if you need isolation.

## Library and development

The package exports `slopq` and TypeScript declarations from `slopq`. Its methods mirror the
commands. Session methods take session IDs. Pass `{ agent }` to `slopq.new` and `slopq.run` to select an
agent. `slopq.ls()` accepts optional `{ cwd, state, parentId }` filters and always returns a flat
newest-activity-first array; `parentId` matches direct workers only. `slopq.rm(id)` deletes a session
and its workers. `slopq.agents()`, `slopq.skills()`,
and `slopq.instructions()` accept an optional `{ cwd }`. They default to the current directory, or to
the session's cwd inside an extension. They also return metadata that the commands omit, such as
descriptions and agent tools. See `agents/` and `extensions/` for bundled agent and tool examples.

```sh
npm run check   # typecheck and Biome
npm run fix     # apply Biome formatting and safe fixes
npm test        # offline tests. Terminal tests need script from util-linux
npm run pack    # build and pack dist/ as slopq-0.1.0.tgz
```
