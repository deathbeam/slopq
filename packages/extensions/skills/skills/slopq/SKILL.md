---
name: slopq
description: Use when asked how slopq works, or when configuring slopq or writing an extension, agent, skill or provider for it. Not for ordinary coding tasks.
---

# slopq

Read the live sources before answering or writing code:

- **Usage:** `slopq --help` and `slopq <command> --help`.
- **Configuration, login, models, agents, packages and writing an extension:** the `README.md` of `@slopq/cli`. In a source checkout it is at the repository root.
- **Extension API:** the doc comments on the types that `@slopq/cli` exports.
- **Examples and package settings:** the README and source of each installed package.

`realpath "$(command -v slopq)"` prints a file in `bin/` inside `@slopq/cli`. The installed packages are in the same `node_modules` directory as this skill's package.

The system prompt is built once, when a session is created, and changes only when someone switches the agent with `slopq edit --agent`. Changes to prompts, agents or skills otherwise need a new session.
