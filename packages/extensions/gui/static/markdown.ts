import type {
  Env,
  MarkdownIt as MarkdownItInstance,
  MarkdownItOptions,
  RendererRule,
  Token,
} from 'markdown-it/browser';

interface MarkdownItConstructor {
  new (options: MarkdownItOptions): MarkdownItInstance;
}

export function createMarkdown(MarkdownIt: MarkdownItConstructor): MarkdownItInstance {
  const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
  md.validateLink = (url) => /^(?:https?|mailto):/i.test(url.trim());
  md.renderer.rules.link_open = (tokens, index, options, _env, self) => {
    tokens[index].attrSet('target', '_blank');
    tokens[index].attrSet('rel', 'noopener noreferrer');
    return self.renderToken(tokens, index, options);
  };
  md.renderer.rules.image = (tokens, index) => md.utils.escapeHtml(tokens[index].content ?? '');
  const cellOpen: RendererRule = (tokens, index, options, _env, self) => {
    const token = tokens[index];
    const align = /text-align:(left|center|right)/.exec(String(token.attrGet('style') ?? ''))?.[1];
    if (align) {
      token.attrs = (token.attrs ?? []).filter(([name]) => name !== 'style');
      token.attrJoin('class', `align-${align}`);
    }
    return self.renderToken(tokens, index, options);
  };
  md.renderer.rules.th_open = cellOpen;
  md.renderer.rules.td_open = cellOpen;
  return md;
}

export function renderMarkdownBlocks(
  md: MarkdownItInstance,
  source: string,
): { key: number; html: string }[] {
  const env: Env = {};
  const tokens = md.parse(source, env);
  const blocks: Token[][] = [];
  let current: Token[] | undefined;
  for (const token of tokens) {
    if (token.level === 0 && token.nesting >= 0) {
      current = [];
      blocks.push(current);
    }
    current!.push(token);
  }
  return blocks.map((block, key) => ({
    key,
    html: md.renderer.render(block, md.options, env),
  }));
}
