# slopq is tmux for agent sessions

You attach to a conversation, not a terminal process. Start work from a shell, watch it from
another terminal, send a correction from a program, then detach. The work continues. When the
runner exits, the session stays on disk and the next message can wake it.

The original design brief was to “build the smallest possible runtime that lets agents interact
with each other, with humans and with existing Unix programs.”

## What belongs in the runtime

- Give each session an ID. A directory can have several conversations, and one task can span
  directories. Start a new session for fresh context. Use `run` for a one-off answer.
- Keep the inbox, messages and events on disk. A viewer can replay and follow a session without
  owning the runner. An idle session needs no resident process.
- Give people, programs and agents the same operations. The CLI, `attach` and extension commands
  use the JavaScript client. In tools and hooks, session operations target direct workers.
  Removing a worker also removes its descendants.
  A worker is an ordinary session you can inspect and steer directly.
- Keep pipes useful. For example, run an external review tool with `exec` in a session's working
  directory and pipe its comments to `send`. The review UI belongs to that tool.

## Where to add a feature

If it manages sessions, make it work without a terminal first. If it changes how an agent works,
start with a Markdown agent definition or an extension. A planner or orchestrator is an agent
with different instructions and tools, not a special kind of session.

Use this check: **if nobody ever runs `attach`, can a shell script or another agent still do the
work and collect the result?**

## Module order

Keep static imports acyclic, including type imports. Within a module, start with imports, types
and constants. Put private helpers before their callers and keep mutually recursive helpers together.

`src/config.ts` reads settings and resolves paths. `src/extensions.ts` owns registration and the
command types that extensions use. The CLI loads it at startup. The JavaScript client and detached
runner load it on demand so importing `slopq` installs no Node resolver hooks.

`src/commands.ts` defines shared commands and formats their output. Only `src/view.ts` and
`bin/slopq.ts` load `src/tui/`, for interactive attach and login.
