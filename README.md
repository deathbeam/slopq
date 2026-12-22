# slopq

slopq runs one prompt or keeps a model conversation on disk.

## Setup

Requires Linux, Node.js `^22.19.0 || >=24.3.0`, npm, a local filesystem, `/proc`, and `flock`.
The `bash` tool also needs `/bin/bash`.
From a checkout, install dependencies and link the command:

```sh
npm ci
npm link
```

Provide credentials for your model provider before you send a prompt. `slopq login <provider>`
saves a credential for that provider (OAuth when supported, or `--api-key` to enter an API key);
`slopq logout <provider>` removes it. `slopq providers` lists provider IDs and their auth status:
`api_key` or `oauth` with the credential source when configured, or `not configured`.
JavaScript clients import `slopq` and call `slopq.login(...)`, `slopq.logout(...)`, `slopq.models(...)`,
and `slopq.providers(...)`.

Only use slopq in trusted projects. Tools run as your user without a sandbox.

## Run one prompt

`--model provider/model` is required unless the agent sets a model. `--thinking` defaults to `off`
unless configured.

```sh
slopq run --model openai/gpt-4.1-mini 'Explain what git diff --cached shows.'
git diff | slopq run --model openai/gpt-4.1-mini 'Review this diff.'
```

Pipe input to `run` to add it to the prompt. Run `slopq --help` or `slopq COMMAND --help` for all
commands and options.

List provider catalogs with `slopq models [provider]`. `--refresh` fetches extension-provided
catalogs and stores them in the XDG cache for later offline runs.

### Provider extensions

Bundled provider extensions in `extensions/providers/` shape provider requests, register derived providers, and refresh their model catalogs.

- **Mistral Vibe:** `mistral` requests use the `mistral-conversations` transport with
  `User-Agent: mistral-client-python/Mistral-Vibe/3.2.4`, an `x-affinity` session ID, and Vibe
  `metadata` fields (OS, client, session, message, and call fields).
  `slopq models mistral --refresh` fetches `/v1/models` with your API key and adds unknown chat
  models with valid context windows, including vision and reasoning capabilities.
- **OpenCode:** free `opencode` requests use `openai-completions` with
  `User-Agent: opencode/1.19.0`, CLI and project headers, a persisted `x-opencode-session`, and
  a fresh `x-opencode-request` per request. A model is free when its provider is `opencode`, its
  API is `openai-completions`, and input and output cost are both 0. Free requests add stand-in
  `bash`, `edit`, `glob`, `grep`, and `read` tool declarations when missing, so Zen accepts them;
  a request with no tools sets `tool_choice: "none"`. Paid models delegate to the built-in
  provider unchanged. `slopq models opencode --refresh` adds unknown chat models whose
  `recommended_api` maps to a supported protocol (`chat-completions`, `messages`, or
  `responses`); Gemini models are skipped because their protocol mapping is unknown.
- **Anthropic OAuth:** shaping applies only to `anthropic-messages` requests carrying an
  `sk-ant-oat` OAuth token; API-key requests pass through unchanged. Shaped requests prepend the
  Claude Code `x-anthropic-billing-header` system block and leave prompts and messages unchanged.
  Shaping syncs the billing version with the transport's reported Claude Code version, retries
  once on `claude_code_version_too_old` and remembers the learned floor, and adds the billing
  block to message-thread continuations. The billing header always uses the `sdk-cli` entrypoint,
  and the extension reads no config file. The adapter is vendored from `@gotgenes/pi-anthropic-auth`
  3.9.0 (MIT). Use `slopq anthropic:status [--account]` to print the version and account summary;
  `--account` includes email and organization name. Set
  `PI_ANTHROPIC_AUTH_CLAUDE_CODE_VERSION` to a bare `X.Y.Z` version to override the bundled Claude
  Code version.

### Provider data

Named sessions store generic provider-specific data in `meta.json` under `providerData`, keyed
by provider, so Mistral `x-affinity` and OpenCode `x-opencode-session` stay stable across
processes. One-off runs and `slopq run` keep provider data in process memory only. `slopq clear`
and `/clear` remove stored and cached provider data before truncating history, and `slopq rm` and
`/rm` delete the session and clear cached provider data.

### Provider extension limits

These extensions are intentionally scoped. The `anthropic` extension reads no config file, has no
Pi TUI integration, and uses slopq's `login`, `logout`, and `anthropic:status` commands instead.
Provider shaping and OAuth flows are covered by offline tests with fake HTTP fixtures; live
Anthropic, Mistral, and OpenCode calls and logins have not been verified.

### Model combos

`extensions/providers/combos.ts` registers the `combo` provider from ordered fallbacks in
`~/.config/slopq/settings.json` (or `$XDG_CONFIG_HOME/slopq/settings.json`):

```json
{ "combos": { "cheap": ["opencode-go/deepseek-v4.1-flash", "mistral/mistral-5-flash"] } }
```

Use `slopq run --model combo/cheap ...`. A later member takes over only if the request fails
before meaningful output or a tool call. Aborts and recognized context overflows stop the combo
without a cooldown. Each other failure starts a 60-second cooldown for that member in this
process. slopq tries members on cooldown last instead of skipping them. Success clears the cooldown.

Configure headers per member. slopq does not forward combo headers, even those set by request
hooks or header transforms. Every provider in a combo can receive your prompts, conversation
history, and tool results. Choose only providers you trust with that data.

The orchestrator's `delegate` tool also accepts aliases from `delegate.models`:

```json
{ "delegate": { "models": { "cheap": "combo/cheap:low" } } }
```

For example, `delegate({ "task": "Review this", "model": "cheap" })` uses `combo/cheap` with `low`
thinking. An explicit `thinking` argument wins over the alias suffix; otherwise the agent role and then
the parent session provide the default.

### Context compaction

When a request approaches the model's context window, slopq summarizes older messages for that
request without rewriting saved messages or events. A session can reuse a cached summary after
a restart or a change of summary model if the covered messages still match and the summary fits.
`run` keeps summaries in memory. On early context overflow, slopq can retry once with a more
compact request to the same model. To choose the summary model, set
`{ "compaction": { "model": "provider/model" } }` in `settings.json`.

## Use a session

```sh
id=$(slopq new --model openai/gpt-4.1-mini)
slopq send "$id" 'Draft a release checklist.'
slopq attach "$id"  # Press Ctrl+C to detach.
slopq wait "$id"
slopq last "$id"
```

If `send` cannot start the runner, it reports the error and leaves the prompt queued. The next
`send` can start the runner, so you do not need to repeat the prompt.

Interactive attach accepts `/ls`, `/agents`, `/skills`, `/instructions`, `/models`, `/providers`, `/last`,
`/interrupt`, `/clear`, `/login`, `/logout`, `/new`, `/attach`, `/rm` and extension commands such as
`/plan`. `/help` lists them with their arguments. Typing `/` opens a menu of commands that match what you
type. Press Tab to complete the selected command or Enter to run it. Tab also completes provider IDs,
session IDs, subcommands and file paths. Relative `--cwd` and `--dir` paths start at the session's directory.

`/attach <id>` switches to another session, and work in the current one continues. `/new` creates a session
and switches to it. It takes the options of `slopq new` and reuses the current session's settings for the
rest. With `--agent`, the model and thinking come from that agent unless you also set them. `/rm <id...>`
permanently deletes sessions and always needs an ID. `/last`, `/interrupt` and `/clear` default to the
attached session.

Other built-in commands, such as `send`, only work in the shell. Type `//text` to send `/text`; unknown
slash commands remain literal prompts. Piped attach behavior is unchanged. Enter API keys only at the login
prompt. Input pasted with the command is discarded.

## Extension commands

Save `.mjs` or `.ts` files in `~/.config/slopq/extensions` or `$XDG_CONFIG_HOME/slopq/extensions`.
slopq loads extensions in order by filename without the suffix. A user file replaces a bundled
file with the same base name. Avoid giving a `.ts` and an `.mjs` file the same base name.

Save this example as `hello.mjs`:

```js
export default (api) => {
	api.registerCommand('hello', (command, ctx) => {
		command
			.description('Print a greeting')
			.argument('<name>')
			.action((name) => ctx.print(`Hello ${name} from ${ctx.cwd}`));
	});
};
```

Run `slopq hello Ada`, or type `/hello Ada` in interactive attach. The CLI loads extensions even
for `--help` and installs their commands after the built-ins. Importing `slopq` in JavaScript
does not load extensions. `models`, `login`, and `run` share one registration per process.

If registration fails, the CLI warns and continues. Earlier registrations stay in effect, but
agent runs fail. Configure commands synchronously. The callback can run more than once, so put
the work in `.action()`. Do not print while loading. That output becomes part of the command output.

Inside an extension, use `ctx.slopq`. In tools and hooks, its session methods reach only this session's
direct workers and need a saved session. The imported `slopq` is for standalone scripts; using it in a
tool creates unrelated sessions.
Do not call `slopq` while registering, only inside tools, hooks and commands.
Hooks receive shared tool definitions. Changes can affect later requests.
Command contexts receive the normal unscoped client. `ctx.session` is the attached session in attach
and is undefined in the shell.

## Plan with agents

The bundled plan extension gives agents `plan`, `plan_task`, `plan_update`, `plan_get` and `plan_list`.
Read the same plan text without a model call using `slopq plan ls` and
`slopq plan get <id> [task]`.
Plans are portable JSON files at `<git root>/.pi/plans/<id>.json`, or under the session cwd
outside Git, in the same shape and with the same task IDs as the Pi plan extension. The
`orchestrator` agent has all five tools, `worker` has `plan_get`, and the default agent has no tools.
Ignore `.pi/plans` and `.pi/worktrees` locally if you do not want to commit them.

Pi and slopq do not share the plan lock. Do not write the same plan from Pi and slopq at the same
time; use one writer at a time between hosts.
