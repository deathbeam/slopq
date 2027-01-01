# @slopq/plan

Extension for [@slopq/cli](https://www.npmjs.com/package/@slopq/cli). Adds the `plan`, `plan_task`, `plan_update`, `plan_get` and `plan_list` tools for multi-task work.

`plan` records the session that created the plan. When a saved session fetches a task with `plan_get`, the task records that session. `plan_get` shows each linked session with its current state.

```sh
slopq install @slopq/plan
```

Also adds the `slopq plans` command to list and read plans.
