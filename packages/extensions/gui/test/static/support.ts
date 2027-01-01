import type { SessionSummary } from '@slopq/cli';

export function stubBrowser(
  options: { hash?: string; stored?: Record<string, string>; fetch?: typeof fetch } = {},
) {
  const location = {
    hash: options.hash ?? '',
    pathname: '/',
    origin: 'http://127.0.0.1:1',
  };
  const stored = options.stored ?? {};
  const pushes: string[] = [];
  const replaces: string[] = [];
  function record(list: string[], url: string) {
    const index = url.indexOf('#');
    location.hash = index < 0 ? '' : url.slice(index);
    list.push(url);
  }
  Object.assign(globalThis, {
    location,
    localStorage: {
      getItem: (key: string) => stored[key] ?? null,
      setItem: (key: string, value: string) => {
        stored[key] = value;
      },
    },
    history: {
      pushState: (_state: unknown, _title: string, url: string) => record(pushes, url),
      replaceState: (_state: unknown, _title: string, url: string) => record(replaces, url),
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  return { location, stored, pushes, replaces };
}

export function row(id: string): SessionSummary {
  return {
    id,
    agent: 'default',
    model: 'faux/faux-1',
    cwd: '/work',
    activity: 1,
    state: 'idle',
    prompt: '',
    active: false,
  };
}
