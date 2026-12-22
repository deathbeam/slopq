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

Provide credentials for your model provider before you send a prompt.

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

## Use a session

```sh
id=$(slopq new --model openai/gpt-4.1-mini)
slopq send "$id" 'Draft a release checklist.'
slopq attach "$id"  # Press Ctrl+C to detach.
slopq wait "$id"
slopq last "$id"
```
