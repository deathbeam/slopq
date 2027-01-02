# @slopq/worker

Extension for [@slopq/cli](https://www.npmjs.com/package/@slopq/cli). Adds the `worker`, `worker_list`, `worker_cancel`, `worker_apply` and `worker_discard` tools for delegating tasks to child sessions, the `orchestrator`, `worker`, `explorer` and `reviewer` agents, and the available-agents section to the system prompt when an agent has the `worker` tool.

```sh
slopq install @slopq/worker
```

An isolated worker edits in its own git clone, and `worker_apply` merges its changes back into the main tree on request. The worker resolves conflicts in its clone.
