import { join } from 'node:path';

import type { JsonObject, Usage } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  type Component,
  Container,
  type EditorTheme,
  getTerminalColorMode,
  indexedColor,
  Markdown,
  type MarkdownTheme,
  mixColors,
  type RgbColor,
  rgbColor,
  Spacer,
  setCapabilityOverrides,
  styleText,
  type TerminalColors,
  Text,
  type TextStyle,
  truncateToWidth,
} from '@earendil-works/pi-tui';

import { parseRecords, readBatches } from '../log.ts';
import type { SessionEvent, SessionMessage } from '../session.ts';
import { errorText, sanitizeText, toolName } from '../text.ts';

// Display link destinations as text, never as terminal actions (even with PI_HYPERLINKS=1).
setCapabilityOverrides({ hyperlinks: false, images: null });

export const dim = style({ dim: true });
const bold = style({ bold: true });

type Tone = ReturnType<typeof createTheme>['input'];

type CacheUsage = Pick<Usage, 'input' | 'cacheRead' | 'cacheWrite'>;

function style(options: TextStyle) {
  return (text: string) => styleText(text, options, getTerminalColorMode());
}

function styleWords(text: string, tone: Tone) {
  return text.replace(/\S+/g, (word) => tone.fg(bold(word)));
}

function promptTokens(usage: CacheUsage) {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

function emptyArg(value: unknown) {
  if (value == null) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === 'object' && Object.keys(value).length === 0;
}

function argText(value: unknown) {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
}

function rgb({ r, g, b }: RgbColor) {
  return rgbColor(r, g, b);
}

function createTheme() {
  // Keep the callbacks held by Text, Markdown and Editor when the palette arrives.
  const tones: { index: number; ink: TextStyle; fill: TextStyle }[] = [];
  function tone(index: number) {
    const ink = { fg: indexedColor(index) },
      fill: TextStyle = {};
    tones.push({ index, ink, fill });
    return {
      fg: style(ink),
      bg: style(fill),
    };
  }
  const input = tone(4),
    accent = input.fg,
    pending = tone(3);
  return {
    input, // User messages
    report: tone(5), // Worker reports and command output
    pending, // Running tools and queued messages
    success: tone(2),
    failure: tone(1),
    editor: {
      borderColor: accent,
      selectList: {
        selectedPrefix: accent,
        selectedText: accent,
        description: dim,
        scrollInfo: dim,
        noMatch: dim,
      },
    } satisfies EditorTheme,
    markdown: {
      heading: accent,
      link: accent,
      linkUrl: dim,
      code: pending.fg,
      codeBlock: (text) => text,
      codeBlockBorder: dim,
      quote: dim,
      quoteBorder: accent,
      hr: dim,
      listBullet: accent,
      bold,
      italic: style({ italic: true }),
      strikethrough: style({ strikethrough: true }),
      underline: style({ underline: true }),
    } satisfies MarkdownTheme,
    apply({ palette, background, foreground }: TerminalColors) {
      if (!palette || !background) return false;
      const base = rgb(background),
        text = foreground && rgb(foreground);
      for (const { index, ink, fill } of tones) {
        const color = rgb(palette[index]);
        ink.fg = text ? mixColors(color, text, 0.5, 'srgb') : color;
        fill.bg = mixColors(base, color, 0.2, 'srgb');
      }
      return true;
    },
  };
}

export class Panel extends Text {
  private content: () => string;

  constructor(tone: Tone, label: string, body: string) {
    super('', 1, 1, tone.bg);
    this.content = () => `${styleWords(label, tone)} ${body}`;
    this.invalidate();
  }

  invalidate() {
    super.invalidate();
    this.setText(this.content());
  }
}

class Detail extends Text {
  private width?: number;
  tone?: Tone;
  name = '';
  output = '';
  expanded = false;
  running = false;
  failed = false;
  args?: JsonObject;
  result?: { text: string; durationMs?: number };

  update(fields: Partial<Detail>) {
    Object.assign(this, fields);
    this.invalidate();
  }

  invalidate() {
    super.invalidate();
    this.width = undefined;
  }

  render(width: number) {
    if (!this.tone) return [];
    if (width !== this.width) {
      function clip(line: string) {
        return sanitizeText(truncateToWidth(line, width - 2, '…'));
      }
      const state = this.failed ? ' failed' : this.running ? ' …' : '';
      function preview(text: string) {
        return sanitizeText(text.replace(/[\n-\r\x85\u2028\u2029].*/s, '…').replaceAll('\t', ' '));
      }
      function multiline(text: string) {
        return sanitizeText(text.replace(/\r\n|[\n\r\x85\u2028\u2029]/g, '\n')).replaceAll(
          '\t',
          ' ',
        );
      }
      const label = (this.expanded ? this.name : preview(this.name)) + state;
      const entries = Object.entries(this.args ?? {}).filter(([, value]) => !emptyArg(value));
      const single = entries.length === 1;
      const args = entries
        .map(([key, value]) => {
          if (this.expanded) {
            return `${single ? '' : `${bold(preview(key))} `}${multiline(argText(value))}`;
          }
          const text = preview(argText(value));
          return single ? text : `${bold(preview(key))} ${text}`;
        })
        .join(this.expanded ? '\n' : '  ');
      const title = [styleWords(label, this.tone), args]
        .filter(Boolean)
        .join(this.expanded ? '\n' : ' ');
      const heading = this.expanded ? title : truncateToWidth(title, width - 2, '…');
      let output = (this.result?.text || this.output).trimEnd();
      if (output && !this.expanded) {
        const lines = output.split('\n', 6);
        output = lines.slice(0, 5).map(clip).join('\n');
        if (lines.length > 5) output += `\n${dim('… Ctrl+O to expand')}`;
      }
      const ms = this.result?.durationMs;
      const took = ms !== undefined && Number.isFinite(ms) && `Took ${(ms / 1000).toFixed(1)}s`;
      this.setText([heading, output, took].filter(Boolean).join('\n\n'));
      this.setCustomBgFn(this.tone.bg);
      this.width = width;
    }
    return super.render(width);
  }
}

class ToolGroup {
  blocks: Detail[] = [];
  starts = 0;
  calls = 0;

  block(index: number) {
    this.blocks[index] ??= new Detail();
    return this.blocks[index];
  }
}

export class Transcript extends Container {
  theme = createTheme();
  eventOffset = 0;
  messageOffset = 0;
  committed = new Set<string>();
  tools = new Map<string, ToolGroup>();
  pending = new Set<Detail>();
  notices = new Map<string, Detail>();
  answer?: Markdown;
  text = '';
  expanded = false;
  private latest?: { usage: Usage; contextWindow?: number };
  private session: CacheUsage = { input: 0, cacheRead: 0, cacheWrite: 0 };

  get usageStats() {
    const latest = this.latest;
    const prompt = latest ? promptTokens(latest.usage) : 0;
    const sessionPrompt = promptTokens(this.session);
    return {
      context:
        latest && latest.contextWindow
          ? { tokens: prompt + latest.usage.output, window: latest.contextWindow }
          : undefined,
      cache:
        sessionPrompt > 0 && (this.session.cacheRead > 0 || this.session.cacheWrite > 0)
          ? this.session.cacheRead / sessionPrompt
          : undefined,
      cacheTokens: this.session.cacheRead,
    };
  }

  add(block: Component) {
    this.addChild(block);
    this.addChild(new Spacer());
  }

  error(message?: string) {
    this.add(new Panel(this.theme.failure, 'Error:', errorText(message)));
  }

  settleNotices() {
    for (const block of this.notices.values())
      block.update({
        tone: this.theme.failure,
        running: false,
        failed: true,
        expanded: this.expanded,
      });
    this.notices.clear();
  }

  toggle() {
    this.expanded = !this.expanded;
    for (const block of this.children) {
      if (block instanceof Detail) block.update({ expanded: this.expanded });
    }
  }

  // Each log can run ahead of the other. Pair occurrences, not just IDs, within one history.
  group(id: string) {
    let group = this.tools.get(id);
    if (!group) {
      group = new ToolGroup();
      this.tools.set(id, group);
    }
    return group;
  }

  event(event: SessionEvent) {
    if (event.type === 'text_delta') {
      if (!this.answer) {
        this.answer = new Markdown('', 1, 0, this.theme.markdown);
        this.add(this.answer);
        this.text = '';
      }
      this.text += sanitizeText(event.delta);
      this.answer.setText(this.text.trimEnd());
      return;
    }
    if (event.type !== 'notice') this.answer = undefined;
    switch (event.type) {
      case 'user': {
        const text = sanitizeText(event.text);
        const report = text.match(/^\[worker [\w-]+ [\w-]+\]/);
        if (!report) return this.add(new Panel(this.theme.input, '>', text));
        const block = new Detail();
        block.update({
          tone: this.theme.report,
          name: report[0],
          output: text.slice(report[0].length).trim(),
          expanded: this.expanded,
        });
        return this.add(block);
      }
      case 'tool_execution_start':
      case 'tool_execution_end': {
        const group = this.group(event.toolCallId);
        const running = event.type === 'tool_execution_start';
        const name = toolName(event);
        let block = !running && group.blocks.findLast((item) => item.running && item.name === name);
        if (!block) {
          block = group.block(group.starts++);
          this.add(block);
          if (event.toolCallId && !block.result) this.pending.add(block);
        }
        const failed = !running && event.isError;
        const output = failed ? errorText(event.error) : '';
        const { failure, pending, success } = this.theme;
        const tone = running ? pending : failed ? failure : success;
        block.update({ name, running, failed, tone, output, expanded: this.expanded });
        break;
      }
      case 'error':
        if (event.runId)
          for (const { blocks } of this.tools.values())
            for (const block of blocks)
              if (block.running)
                block.update({ running: false, failed: true, tone: this.theme.failure });
        this.settleNotices();
        this.error(event.message);
        break;
      case 'assistant_end': {
        if (event.stopReason === 'error' || event.stopReason === 'aborted') this.settleNotices();
        const { usage } = event;
        if (!usage || promptTokens(usage) <= 0) break;
        this.latest = { usage, contextWindow: event.contextWindow };
        this.session.input += usage.input;
        this.session.cacheRead += usage.cacheRead;
        this.session.cacheWrite += usage.cacheWrite;
        break;
      }
      case 'interrupt':
        this.settleNotices();
        this.add(new Text(dim('[interrupted]'), 1, 0));
        break;
      case 'notice': {
        const title = sanitizeText(event.title);
        let block = this.notices.get(title);
        if (event.state !== 'running') this.notices.delete(title);
        if (!block) {
          block = new Detail();
          this.add(block);
          if (event.state === 'running') this.notices.set(title, block);
        }
        block.update({
          tone: {
            running: this.theme.pending,
            done: this.theme.report,
            failed: this.theme.failure,
          }[event.state],
          name: title,
          args: { text: sanitizeText(event.text) },
          running: event.state === 'running',
          failed: event.state === 'failed',
          expanded: this.expanded,
        });
        break;
      }
      case 'run_start':
        this.settleNotices();
        break;
      case 'clear':
        this.settleNotices();
        this.committed.clear();
        this.latest = undefined;
        this.session = { input: 0, cacheRead: 0, cacheWrite: 0 };
        for (const { blocks } of this.tools.values()) {
          for (const block of blocks) {
            const tone = block.failed ? this.theme.failure : this.theme.success;
            block.update({ args: undefined, result: undefined, running: false, tone });
          }
        }
        this.tools = new Map();
        this.pending.clear();
        this.messageOffset = 0;
        this.add(new Text(dim('[cleared]'), 1, 0));
        break;
    }
  }

  message(message: SessionMessage) {
    if (message.role === 'user' && typeof message.requestId === 'string')
      this.committed.add(message.requestId);
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      // Pi saves partial calls on these turns without emitting tool execution events.
      if (message.stopReason === 'error' || message.stopReason === 'aborted') return;
      for (const call of message.content) {
        if (call.type !== 'toolCall') continue;
        const group = this.group(call.id);
        group.block(group.calls++).update({ args: call.arguments });
      }
    } else if (message.role === 'toolResult') {
      const group = this.group(message.toolCallId);
      const block = group.block(Math.max(0, group.calls - 1));
      const text = sanitizeText(contentText(message.content ?? []));
      block.update({ result: { text, durationMs: message.durationMs } });
      this.pending.delete(block);
    }
  }

  async refresh(dir: string, signal?: AbortSignal, readMessages = false) {
    const before = this.eventOffset;
    const events: () => Promise<void> = async () => {
      for await (const { data, offset } of readBatches(join(dir, 'events.jsonl'), {
        offset: this.eventOffset,
        signal,
      })) {
        for (const event of parseRecords<SessionEvent>(data)) this.event(event);
        this.eventOffset = offset;
      }
    };
    await events();
    let changed = before !== this.eventOffset;
    // The end event can precede the committed result, especially for parallel tools.
    if (this.pending.size || readMessages) {
      const generation = this.tools;
      for await (const { data, offset } of readBatches(join(dir, 'messages.jsonl'), {
        offset: this.messageOffset,
        signal,
      })) {
        changed = true;
        // A concurrent clear may have replaced the bytes under our cursor.
        await events();
        if (generation !== this.tools) break;
        for (const message of parseRecords<SessionMessage>(data)) this.message(message);
        this.messageOffset = offset;
      }
    }
    return changed;
  }
}
