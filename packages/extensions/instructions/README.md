# @slopq/instructions

Extension for [@slopq/cli](https://www.npmjs.com/package/@slopq/cli). Adds `AGENTS.md` files to the system prompt as an instructions section. Global files come first, then files from the Git root down to the session directory.

```sh
slopq install @slopq/instructions
```

Also adds the `slopq instructions` command, which lists the `AGENTS.md` files in prompt order.
