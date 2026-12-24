import { Option } from 'commander';
import {
  alignedRows,
  type CommandContext,
  disappeared,
  type ExtensionAPI,
  formatTokens,
  oneLine,
  parseWhen,
  sanitizeText,
} from 'slopq';

interface UsageRow {
  model: string;
  cost: number;
  input: number;
  output: number;
  cache: number;
  errors: number;
}

function tokens(row: UsageRow) {
  return row.input + row.output + row.cache;
}

async function collectUsage(ctx: CommandContext, after?: number, before?: number) {
  const start = after ?? (before === undefined ? new Date().setHours(0, 0, 0, 0) : undefined);
  const rows = new Map<string, UsageRow>();
  const sessions = await ctx.slopq.ls({
    parent: ctx.session?.id,
    after: start,
    signal: ctx.signal,
  });
  for (const { id } of sessions) {
    try {
      for await (const message of ctx.slopq.messages(id, { signal: ctx.signal })) {
        if (
          message.role !== 'assistant' ||
          (start !== undefined && message.timestamp < start) ||
          (before !== undefined && message.timestamp >= before)
        )
          continue;
        const model = `${message.provider}/${message.model}`;
        const row = rows.get(model) ?? {
          model,
          cost: 0,
          input: 0,
          output: 0,
          cache: 0,
          errors: 0,
        };
        row.cost += message.usage.cost.total;
        row.input += message.usage.input;
        row.output += message.usage.output;
        row.cache += message.usage.cacheRead + message.usage.cacheWrite;
        if (message.stopReason === 'error') row.errors++;
        rows.set(model, row);
      }
    } catch (error) {
      if (!disappeared(error, id)) throw error;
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
  return [row.model, row.cost, row.input, row.output, row.cache, row.errors].map(String);
}

function usageRows(rows: readonly UsageRow[]) {
  if (!process.stdout.isTTY) return rows.map((row) => usageFields(row).map(oneLine).join('\t'));
  if (!rows.length) return [];
  const total: UsageRow = { model: 'total', cost: 0, input: 0, output: 0, cache: 0, errors: 0 };
  for (const row of rows) {
    total.cost += row.cost;
    total.input += row.input;
    total.output += row.output;
    total.cache += row.cache;
    total.errors += row.errors;
  }
  const cells = [
    ['model', 'cost', 'in', 'out', 'cache', 'errors'],
    ...rows.map((row) => [
      row.model,
      formatCost(row.cost),
      formatTokens(row.input),
      formatTokens(row.output),
      formatTokens(row.cache),
      String(row.errors),
    ]),
    [
      total.model,
      formatCost(total.cost),
      formatTokens(total.input),
      formatTokens(total.output),
      formatTokens(total.cache),
      String(total.errors),
    ],
  ].map((row) => row.map((cell) => sanitizeText(oneLine(cell))));
  return alignedRows(cells);
}

export default function register(api: ExtensionAPI) {
  api.registerCommand('usage', (command, ctx) => {
    command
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
        for (const row of usageRows(rows)) ctx.print(row);
      });
  });
}
