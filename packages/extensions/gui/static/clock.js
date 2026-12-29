// One timer per page; the rows that are visible subscribe and update their own time text.
export function createClock(interval = 100) {
  const listeners = new Set();
  let timer;
  return {
    add(listener) {
      listeners.add(listener);
      timer ??= setInterval(() => {
        const now = Date.now();
        for (const listener of listeners) listener(now);
      }, interval);
    },
    remove(listener) {
      listeners.delete(listener);
      if (listeners.size > 0) return;
      clearInterval(timer);
      timer = undefined;
    },
  };
}

export const clock = createClock();
