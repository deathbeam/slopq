import {
  type CommandContext,
  type ExtensionAPI,
  isMissing,
  formatTokens,
  parseWhen,
  table,
} from '@slopq/cli';
import { formatDuration } from '@slopq/cli/transcript';
import { Option } from 'commander';

interface UsageRow {
  model: string;
  cost: number;
  input: number;
  output: number;
  cache: number;
  errors: number;
  ttftMs: number;
  ttftCount: number;
  timedOutput: number;
  generationMs: number;
}

function tokens(row: UsageRow) {
  return row.input + row.output + row.cache;
}

async function collectUsage(ctx: CommandContext, after?: number, before?: number) {
  const start = after ?? (before === undefined ? new Date().setHours(0, 0, 0, 0) : undefined);
  const rows = new Map<string, UsageRow>();
  const seen = new Set<string>();
  const sessions = await Array.fromAsync(
    ctx.slopq.ls({
      parent: ctx.session?.id,
      after: start,
      signal: ctx.signal,
    }),
  );
  for (const { id } of sessions) {
    try {
      for await (const update of ctx.slopq.logs(id, {
        type: ['message'],
        signal: ctx.signal,
      })) {
        const message = update.message;
        if (
          message.role !== 'assistant' ||
          (start !== undefined && message.timestamp < start) ||
          (before !== undefined && message.timestamp >= before)
        )
          continue;
        const key = message.id ?? JSON.stringify(message);
        if (seen.has(key)) continue;
        seen.add(key);
        const model = `${message.provider}/${message.model}`;
        const row = rows.get(model) ?? {
          model,
          cost: 0,
          input: 0,
          output: 0,
          cache: 0,
          errors: 0,
          ttftMs: 0,
          ttftCount: 0,
          timedOutput: 0,
          generationMs: 0,
        };
        row.cost += message.usage.cost.total;
        row.input += message.usage.input;
        row.output += message.usage.output;
        row.cache += message.usage.cacheRead + message.usage.cacheWrite;
        if (message.stopReason === 'error') row.errors++;
        if (message.timing) {
          row.ttftMs += message.timing.firstTokenMs;
          row.ttftCount++;
          if (message.timing.generationMs !== undefined) {
            row.timedOutput += message.usage.output;
            row.generationMs += message.timing.generationMs;
          }
        }
        rows.set(model, row);
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  return [...rows.values()]
    .filter((row) => row.cost !== 0 || tokens(row) !== 0 || row.errors !== 0)
    .sort((a, b) => b.cost - a.cost || tokens(b) - tokens(a) || a.model.localeCompare(b.model));
}

function formatCost(cost: number) {
  if (cost === 0) return '$0.00';
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  if (cost < 100) return `$${cost.toFixed(2)}`;
  return `$${Math.round(cost).toLocaleString('en-US')}`;
}

function usageFields(row: UsageRow) {
  return [
    row.model,
    row.cost,
    row.input,
    row.output,
    row.cache,
    row.errors,
    row.ttftCount > 0 ? row.ttftMs / row.ttftCount : '',
    row.generationMs > 0 ? row.timedOutput / (row.generationMs / 1000) : '',
  ].map(String);
}

function usageRows(rows: readonly UsageRow[], scoped: boolean) {
  const columns = ['model', 'cost', 'in', 'out', 'cache', 'errors', 'ttft', 'tok/s'];
  if (!process.stdout.isTTY) return table(columns, rows.map(usageFields));
  if (!rows.length) return [scoped ? 'No usage in this session or its workers' : 'No usage'];
  const total: UsageRow = {
    model: 'total',
    cost: 0,
    input: 0,
    output: 0,
    cache: 0,
    errors: 0,
    ttftMs: 0,
    ttftCount: 0,
    timedOutput: 0,
    generationMs: 0,
  };
  for (const row of rows) {
    total.cost += row.cost;
    total.input += row.input;
    total.output += row.output;
    total.cache += row.cache;
    total.errors += row.errors;
  }
  function cells(row: UsageRow) {
    const rate = row.generationMs > 0 ? row.timedOutput / (row.generationMs / 1000) : undefined;
    return [
      row.model,
      formatCost(row.cost),
      formatTokens(row.input),
      formatTokens(row.output),
      formatTokens(row.cache),
      String(row.errors),
      formatDuration(row.ttftCount > 0 ? row.ttftMs / row.ttftCount : undefined),
      rate === undefined ? '' : rate < 10 ? rate.toFixed(1) : String(Math.round(rate)),
    ];
  }
  return table(columns, [...rows.map(cells), cells(total)]);
}

export default function register(api: ExtensionAPI) {
  api.on('messageEnd', ({ message }, ctx) => {
    if (
      message.role !== 'assistant' ||
      message.stopReason === 'error' ||
      message.stopReason === 'aborted'
    )
      return;
    const previous = ctx.messages
      .slice(0, -1)
      .findLast(
        (older) =>
          older.role === 'assistant' &&
          older.stopReason !== 'error' &&
          older.stopReason !== 'aborted',
      );
    if (
      previous?.role !== 'assistant' ||
      previous.provider !== message.provider ||
      previous.model !== message.model
    )
      return;
    const previousPrompt =
      previous.usage.input + previous.usage.cacheRead + previous.usage.cacheWrite;
    if (
      previousPrompt <= 20_000 ||
      previous.usage.cacheRead + previous.usage.cacheWrite === 0 ||
      message.usage.cacheRead * 2 >= previousPrompt ||
      // shortcut: a compaction that removes under 30% still reports a miss; check the compaction time if that misleads.
      (message.usage.input + message.usage.cacheRead + message.usage.cacheWrite) * 10 <
        previousPrompt * 7
    )
      return;
    const tokens = message.usage.input + message.usage.cacheWrite;
    const cost = message.usage.cost.input + message.usage.cost.cacheWrite;
    ctx.notify({
      title: 'Cache miss',
      text: `~${formatTokens(tokens)} tokens re-read${cost === 0 ? '' : `, ${formatCost(cost)}`}`,
      state: 'done',
    });
  });

  api.registerCommand('usage', (command, ctx) => {
    command
      .summary('Show usage and estimated cost')
      .description('Show per-model usage and list-price cost estimates from saved replies')
      .addOption(new Option('--after <when>', 'include calls at or after this time'))
      .addOption(new Option('--before <when>', 'include calls before this time'))
      .action(async ({ after, before }: { after?: string; before?: string }) => {
        const reference = new Date();
        const rows = await collectUsage(
          ctx,
          after === undefined ? undefined : await parseWhen(after, reference),
          before === undefined ? undefined : await parseWhen(before, reference),
        );
        for (const row of usageRows(rows, ctx.session !== undefined)) ctx.print(row);
      });
  });
}
