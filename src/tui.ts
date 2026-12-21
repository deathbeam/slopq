import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { JsonObject } from '@earendil-works/pi-ai';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  type Component,
  Container,
  Editor,
  type EditorTheme,
  getTerminalColorMode,
  indexedColor,
  isKeyRelease,
  Markdown,
  type MarkdownTheme,
  matchesKey,
  mixColors,
  ProcessTerminal,
  type RgbColor,
  rgbColor,
  Spacer,
  setCapabilityOverrides,
  styleText,
  type TerminalColors,
  Text,
  type TextStyle,
  TuiMainScreen,
  truncateToWidth,
} from '@earendil-works/pi-tui';
import { slopq } from 'slopq';
import {
  logPollMs,
  readBatches,
  records,
  type Session,
  type SessionEvent,
  type SessionMessage,
  type SessionStatus,
  sessionDir,
  status,
} from './session.ts';
import { errorText, safe, toolName } from './view.ts';

// Display link destinations as text, never as terminal actions (even with PI_HYPERLINKS=1).
setCapabilityOverrides({ hyperlinks: false, images: null });
const style = (options: TextStyle) => (text: string) =>
  styleText(text, options, getTerminalColorMode());
const dim = style({ dim: true }),
  bold = style({ bold: true });
const rgb = ({ r, g, b }: RgbColor) => rgbColor(r, g, b);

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
      get tinted() {
        return !!fill.bg;
      },
    };
  }
  const user = tone(4),
    accent = user.fg;
  return {
    user,
    worker: tone(5),
    tool: tone(2),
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
      code: tone(3).fg,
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
        fill.bg = mixColors(base, color, 0.125, 'srgb');
      }
      return true;
    },
  };
}

type Tone = ReturnType<typeof createTheme>['user'];

class Panel extends Text {
  private content: () => string;

  constructor(tone: Tone, label: string, body: string, padding: number) {
    super('', 1, padding, tone.bg);
    this.content = () => (label === '>' && tone.tinted ? body : `${tone.fg(bold(label))} ${body}`);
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
  worker = false;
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
      const clip = (line: string) => safe(truncateToWidth(line, width - 2, '…'));
      let state = this.failed ? ' failed' : this.running ? ' …' : '';
      if (!state && !this.worker && !this.result) state = ' done';
      const preview = (text: string) =>
        safe(text.replace(/[\n-\r\x85\u2028\u2029].*/s, '…').replaceAll('\t', ' '));
      const label = (this.expanded ? this.name : preview(this.name)) + state;
      let args = '';
      if (this.args && this.expanded) {
        args = safe(JSON.stringify(this.args, null, 2));
      } else if (this.args) {
        const entries = Object.entries(this.args);
        args = entries
          .map(([key, value]) => {
            const string = typeof value === 'string' && value !== '';
            if (entries.length === 1 && string) return preview(value);
            return `${preview(key)}=${preview(string ? value : JSON.stringify(value))}`;
          })
          .join('  ');
      }
      const title = [label, args].filter(Boolean).join(this.expanded ? '\n' : ' ');
      const header = this.expanded ? title : clip(title);
      const heading =
        this.tone.fg(bold(header.slice(0, label.length))) + header.slice(label.length);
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
  tools = new Map<string, ToolGroup>();
  pending = new Set<Detail>();
  answer?: Markdown;
  text = '';
  expanded = false;

  add(block: Component) {
    this.addChild(block);
    this.addChild(new Spacer());
  }

  error(message?: string) {
    this.add(new Panel(this.theme.failure, 'Error:', errorText(message), 0));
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
      this.text += safe(event.delta);
      this.answer.setText(this.text.trimEnd());
      return;
    }
    this.answer = undefined;
    switch (event.type) {
      case 'user': {
        const text = safe(event.text);
        const report = text.match(/^\[worker [\w-]+ [\w-]+\]/);
        if (!report) return this.add(new Panel(this.theme.user, '>', text, 1));
        const block = new Detail();
        block.update({
          worker: true,
          tone: this.theme.worker,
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
        const tone = failed ? this.theme.failure : this.theme.tool;
        block.update({ name, running, failed, tone, output, expanded: this.expanded });
        break;
      }
      case 'error':
        this.error(event.message);
        break;
      case 'interrupt':
        this.add(new Text(dim('[interrupted]'), 1, 0));
        break;
      case 'clear':
        for (const { blocks } of this.tools.values()) {
          for (const block of blocks) block.update({ args: undefined, result: undefined });
        }
        this.tools = new Map();
        this.pending.clear();
        this.messageOffset = 0;
        this.add(new Text(dim('[cleared]'), 1, 0));
        break;
    }
  }

  message(message: SessionMessage) {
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
      const text = safe(contentText(message.content ?? []));
      block.update({ result: { text, durationMs: message.durationMs } });
      this.pending.delete(block);
    }
  }

  async refresh(dir: string, signal?: AbortSignal) {
    const before = this.eventOffset;
    const events = async () => {
      for await (const { data, offset } of readBatches(join(dir, 'events.jsonl'), {
        offset: this.eventOffset,
        signal,
      })) {
        for (const event of records<SessionEvent>(data)) this.event(event);
        this.eventOffset = offset;
      }
    };
    await events();
    let changed = before !== this.eventOffset;
    // The end event can precede the committed result, especially for parallel tools.
    if (this.pending.size) {
      const generation = this.tools;
      for await (const { data, offset } of readBatches(join(dir, 'messages.jsonl'), {
        offset: this.messageOffset,
        signal,
      })) {
        changed = true;
        // A concurrent clear may have replaced the bytes under our cursor.
        await events();
        if (generation !== this.tools) break;
        for (const message of records<SessionMessage>(data)) this.message(message);
        this.messageOffset = offset;
      }
    }
    return changed;
  }
}

export async function interactive({ id, agent, model, thinking, cwd }: Session) {
  const dir = sessionDir(id);
  const controller = new AbortController();
  const { signal } = controller;
  const detach = () => controller.abort();
  const fail = (error: unknown) => controller.abort(error);
  class Screen extends TuiMainScreen {
    render(width: number) {
      // Pi's editor needs at least two content columns for wide characters.
      return width < 4 ? ['…'] : super.render(width);
    }

    doRender() {
      // Pi schedules redraws outside the log reader's try/finally.
      try {
        super.doRender();
      } catch (error) {
        fail(error);
      }
    }
  }
  const tui = new Screen(new ProcessTerminal());
  const transcript = new Transcript();
  const editor = new Editor(tui, transcript.theme.editor, { paddingX: 1 });
  let footer = '';
  tui.addChild(transcript);
  tui.addChild(editor);
  tui.addChild({ render: (width) => [truncateToWidth(footer, width)], invalidate() {} });
  tui.setFocus(editor);
  editor.onSubmit = (text) => {
    if (!text) return;
    editor.addToHistory(text);
    slopq.send(id, text).catch((error: unknown) => {
      transcript.error(error instanceof Error ? error.message : undefined);
      tui.requestRender();
    });
  };
  tui.addInputListener((data) => {
    if (signal.aborted || isKeyRelease(data)) return { consume: true };
    if (matchesKey(data, 'ctrl+o')) {
      transcript.toggle();
      tui.requestRender();
      return { consume: true };
    }
    if (matchesKey(data, 'ctrl+c') || (matchesKey(data, 'ctrl+d') && !editor.getText())) {
      detach();
      return { consume: true };
    }
    return { data: data.replace(/[\x80-\x9f\p{Bidi_Control}]/gu, '') };
  });
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const name of signals) process.on(name, detach);
  process.stdin.on('end', detach).on('close', detach).on('error', fail);
  process.stdout.on('error', fail);
  try {
    tui.start();
    const apply = (colors: TerminalColors) => {
      if (signal.aborted || !transcript.theme.apply(colors)) return;
      transcript.invalidate();
      tui.requestRender();
    };
    tui.queryTerminalColors({ timeoutMs: 0, onLateReply: apply }).then(apply, () => {});
    let state: SessionStatus['state'] | undefined;
    while (!signal.aborted) {
      const changed = await transcript.refresh(dir, signal);
      const next = status(dir).state;
      if (changed || state !== next) {
        state = next;
        const fields = [state, agent, model, thinking, 'Ctrl+O details', 'Ctrl+D detach', cwd];
        footer = dim(safe(fields.filter(Boolean).join(' · ')).replace(/\s/g, ' '));
        tui.requestRender();
      }
      await sleep(logPollMs);
    }
    const reason: unknown = signal.reason;
    if (!(reason instanceof Error && reason.name === 'AbortError')) throw reason;
  } finally {
    detach();
    tui.stop();
    for (const name of signals) process.off(name, detach);
    process.stdin.off('end', detach).off('close', detach).off('error', fail);
    process.stdout.off('error', fail);
  }
}
