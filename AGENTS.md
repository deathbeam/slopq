# slopq

A small runtime for agent sessions that live on disk. Read `DESIGN.md` before adding a feature, moving code between modules or touching a provider extension.

## Commands

```sh
npm run check                      # types, lint and formatting
npm run fix                        # apply formatting and safe lint fixes
npm test                           # full suite
node --test test/runner.test.ts    # one file
node bin/slopq.ts --help           # run from source, no build step
```

A change is done when `npm run check` and `npm test` both pass. Do not format or order code by hand. Run `npm run fix`, then fix only what it still reports.

## Where code goes

- `src/` is the runtime: sessions, runner, agent loop, client. `extensions/` holds every tool and provider, `agents/` the bundled agent prompts. Put new tools in an extension.
- Every operation works without a terminal first. `attach` is only a view over a session.
- Extensions import from `slopq`, the public surface in `src/index.ts`.
- Agents get only the tools their frontmatter lists, so a new tool also needs adding to the agents that should have it.

## Rules

- Node runs the TypeScript directly: use erasable syntax only and `.ts` in relative imports.
- Static imports stay acyclic, including type imports.
- Place top-level constants by hand above types and functions, except where load-time dependencies or side-effect order require otherwise.
- Session files are shared between processes. Change them under the existing locks in `src/lock.ts` and `src/session.ts`.
- Core caps long tool results at about 50 KiB (`DESIGN.md` lists the exceptions). Tools that stream use `createOutputCollector` for the same limit.
- Prefer deleting code, Node built-ins and installed dependencies over new abstractions or packages.
- Model inputs use `provider/model[:thinking]`; an omitted suffix means `off`.
- Comment only a reason the code cannot show, in one line.

## Tests

- Tests run offline: use the faux provider and mocked `fetch`.
- Give each test a temporary `HOME` and XDG directories, so it never reads real credentials or sessions.
- Test through the CLI or client where possible. A bug fix starts with a test that fails without it.
- Test files mirror the source path (`src/tui/attach.ts` -> `test/tui/attach.test.ts`); split a large one as `<source>-<topic>.test.ts`. Shared helpers live in `test/support/`.

## Docs

- `README.md` is a short user introduction plus common recipes: what it is, why, install and usage. Command details belong in `--help`.
- Design decisions and internals go in `DESIGN.md`.
