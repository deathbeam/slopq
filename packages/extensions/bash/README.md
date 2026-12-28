# @slopq/bash

Adds the `bash` tool for running commands in the session directory, with streaming output, truncation and image support.

```sh
slopq install @slopq/bash
```

## Settings

`bash.wrapper` wraps each bash child process with your own command, such as a sandbox script:

```json
{
  "bash": {
    "wrapper": ["sandbox"]
  }
}
```
