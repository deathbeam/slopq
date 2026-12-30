# @slopq/bash

Extension for [@slopq/cli](https://www.npmjs.com/package/@slopq/cli). Adds the `bash` tool for running commands in the session directory, with truncation and image support.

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

`bash.timeout` sets the time limit for each `bash` command in seconds. The default is 300, and the allowed range is 1 to 86400. A `timeout` tool argument overrides the setting for one call.
