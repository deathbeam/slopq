# slopq

A small runtime for agent sessions that live on disk.

## Commands

```sh
npm run check                      # types, lint and formatting
npm run fix                        # apply formatting and safe lint fixes
npm test                           # full suite
node --test test/runner-wait.test.ts    # one file
node packages/cli/bin/slopq.ts --help           # run from source, no build step
```

A change is done when `npm run check` and `npm test` both pass. Do not format or order code by hand. Run `npm run fix`, then fix only what it still reports.

In an isolated clone, run `npm ci` first. Without its own `node_modules`, `@slopq/cli` resolves to the parent checkout, so the tests run that code instead of yours.

## Where code goes

- `packages/cli/src/` is the runtime: sessions, runner, agent loop, client. `packages/cli/agents/` holds the bundled `default` agent. `slopq` bundles no extensions. Each extension package under `packages/extensions/<name>/` is `@slopq/<name>` and holds `extensions/<name>.ts`, plus optional `src/`, `agents/`, `skills/` and `test/`. Put new tools and role agents in an extension package.
- If it changes how an agent works, start with a Markdown agent definition or an extension. A planner or orchestrator is an agent with instructions and tools, not a special kind of session.
- Every operation works without a terminal first. `attach` is only a view over a session: if nobody ever runs it, a shell script or another agent must still be able to do the work and collect the result.
- Give people, programs and agents the same operations. The CLI, `attach` and extension commands use the JavaScript client, and hosts give built-in and extension commands the same `CommandContext`.
- Name a client method after its CLI command and an option after its flag; only `withSession` has no command. `ls` and `logs` return async generators that end, or continue with `watch: true` (`--watch`); `logs` takes `type` to select update kinds.
- A worker is an ordinary session you can inspect and steer directly. In tools and hooks, session operations target direct workers.
- Sessions are addressed by ID, not by directory: a directory can hold several conversations and one task can span directories. `run` is for a one-off answer. Inbox, messages and events stay on disk, so a viewer can follow a session without owning the runner and an idle session needs no process.
- Keep pipes useful. `send` and `run` read stdin, and external tools own their UI.
- Extensions import from `@slopq/cli`, the public surface in `packages/cli/src/index.ts`. Export only what an extension needs, and prefer one function that does the whole job over several that callers must combine.
- Same-name agent files merge: `tools` lists add up, and other fields come from the nearest file that sets them. An agent without a `tools` list gets every installed tool, so shipped agents list theirs.
- Core knows nothing about specific providers, compaction, skills, `AGENTS.md`, `<environment>` or the worker's available-agents section. Provider wire behavior lives in the provider packages under `packages/extensions/`; compaction lives in `packages/extensions/compaction/extensions/compaction.ts` and has no core hook; skills, instructions, environment and the worker's available-agents section live in their extension packages.
- Extensions load only from installed packages, as the files in each package's `extensions/` directory. The extension name is the filename without its suffix, and installed packages share one name namespace; two packages providing the same name is an error.
- Slopq never loads extensions from project or home `.agents/` directories. Agents can write to project `.agents/` from inside the sandbox, and extensions run outside it with the user's full permissions.
- Extension capabilities stay generic: hooks, named system-prompt sections, per-session data and owning a session with `withSession`.
- Importing `@slopq/cli` must not install Node resolver hooks. The client and detached runner load extensions on demand.
- The `@slopq/tui` package registers `attach` and holds the terminal UI; `@slopq/gui` registers `gui` and holds the browser UI. Only `packages/cli/bin/slopq.ts` loads `packages/cli/src/auth-prompt.ts`, for interactive login.

## Rules

- The project is in heavy development: change APIs, flags and formats freely, without compatibility code or deprecations. Saved sessions must stay readable.
- Node runs the TypeScript directly: use erasable syntax only and `.ts` in relative imports.
- Browser code in `packages/extensions/gui/static/` is TypeScript served as `.ts` from source and compiled `.js` in packages; its tests live in `packages/extensions/gui/test/static/` and are `.test.ts`. `packages/extensions/gui/tsconfig.json` adds DOM types there only, so Node code never sees `document` or `window`.
- Static imports stay acyclic, including type imports.
- Place top-level constants by hand above types and functions, except where load-time dependencies or side-effect order require otherwise.
- Session files are shared between processes. Change them under the existing locks in `packages/cli/src/lock.ts` and `packages/cli/src/session.ts`.
- Events say when something happens, saved messages say what. Text of an unfinished answer goes only to `live.json`, never into `events.jsonl`.
- `meta.json` is authoritative for session ownership, cwd and title. Listings discover child and cwd entries from symlink names only and never resolve link targets.
- Core caps executed tool results and tool-thrown errors at 50 KiB plus a marker, with 2 KiB of headroom before cutting. Image blocks, argument-validation errors, blocked calls and hook-thrown errors bypass the cap. Argument-validation errors can echo the full arguments. Tools that stream use `createOutputCollector`: it keeps the end and bounds the spill file at 10 MiB.
- `bash.wrapper` wraps each bash child, not the runner, so the child gets the session cwd, `SLOPQ_AGENT`, and `SLOPQ_SESSION` for a saved session. The wrapper owns sandbox policy, and other tools and extensions stay in the slopq process.
- The session system prompt is built once at creation from the agent prompt and the named sections returned by `buildSystemPrompt`, and changes only when a person switches the agent or working directory, so the cached prefix stays valid. Core runs these handlers once, also for `slopq prompt` and one-off `run`, before the session exists.
- `buildSystemPrompt` handlers run in extension name order and see the sections collected so far. They return a record of section names: string values set or replace a section in place, and `null` values remove it. A failed extension load or a thrown handler error fails `new`, `prompt` and `run`; `slopq prompt` fails too rather than print a prompt without its instructions.
- The `skills` extension adds its section whenever there are skills. The worker's available-agents section needs the tool name `worker`; a custom replacement tool does not open it.
- The orchestrator uses `cacheRetention: long` because it waits more than five minutes for workers between turns. Workers keep the default because a long cache would raise their input cost. Compaction summaries use `none`.
- Retry classification, overflow detection, event buffering and retry limits stay in `packages/cli/src/retry.ts`. The agent supplies the overflow callback; combo supplies the response status and sets `failure` on its final error.
- `beforeModelCall` handlers run in extension name order (filename without suffix), so a handler whose name sorts after `compaction` can grow the request again.
- Extensions share one `ctx.data` key namespace, so start each key with the extension name.
- Published extension packages ship JavaScript, because Node does not run TypeScript under `node_modules`. Local packages installed by path stay symlinked, so their `.ts` loads.
- The build copies `extensions/` plus whatever else the package's `files` lists, so a package that adds `src/`, `agents/` or `skills/` must list them in `files` or they are not published.
- `npm run build` runs `tsc` on an extension package's own `tsconfig.build.json`, emitting to `dist/extensions/<name>`.
- Prefer deleting code, Node built-ins and installed dependencies over new abstractions or packages.
- Release by running the Release workflow on `main` with a version; it bumps, tags and publishes every changed package, so do not bump versions by hand (hand bumps are kept for minor or major changes). Root `package.json` stays `private: true`, and each package has its own version.
- Model inputs use `provider/model[:thinking]`; an omitted suffix means `off`. An agent's model comes from an explicit option, `models[<agent>]`, the agent file, the parent session, then `models.default`.
- Code reads facts from structured fields, ids, codes and statuses, never by matching text written for people or for the model. If a field is missing, add it where the text is written. Accepted exceptions: errors from model providers and pi-ai that exist only as text, and the `[image N]` placeholder in the TUI input box.
- Comment only a reason the code cannot show, in one line.
- Do the operation or fail early with a clear error. Add recovery, rollback or race handling only for a case that loses user data or happens in normal use.

## Tests

- Tests run offline: use the faux provider and mocked `fetch`.
- Give each test a temporary `HOME` and XDG directories, so it never reads real credentials or sessions.
- Test behavior that can break, not that a named file, export or string exists. Test each behavior once, through the client where possible; the CLI, terminal and GUI each get one check that they reach it, and a shipped mechanism gets one fixture, not one per shipped agent, skill or package. Before adding a test, name the production line that only it catches. A bug fix starts with a test that fails without it.
- Read shipped prompts and docs from their source file when a test needs them; do not assert their wording.
- Before deleting a test, break the production line it guards and watch another test fail.
- Wait with `until` for the state the next step needs; an earlier side effect is a race. A slash command changes files and prints output before submit is enabled again, and Enter is ignored until then, so `await screen.ready()` before typing the next one.
- Use `writeJsonAtomic` for session JSON that another process reads during the test.
- `screen.text()` and `screen.frame()` are recordings in which a repainted row can appear twice: assert that text appears, not how often.
- After changing `test/support/` or a terminal test, also run `taskset -c 0-3 npm test`: CI has 4 cores, and timing bugs show up only under some loads.
- Core and script tests live under `test/`; each extension's tests live in its package's `test/` directory. Test files mirror the source path (`packages/extensions/tui/src/attach.ts` -> `packages/extensions/tui/test/attach-lifecycle.test.ts`); split a large one as `<source>-<topic>.test.ts`. Shared helpers live in `test/support/`.

## Docs

- `README.md` is the short user introduction and recipes: what it is, why, install, settings and usage. Command details belong in `--help`.
- Extension authors read contracts from doc comments on exported types. Keep those contracts accurate.
