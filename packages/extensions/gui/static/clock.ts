export type ClockListener = (now: number) => void;

export interface Clock {
  add(listener: ClockListener): void;
  remove(listener: ClockListener): void;
}

// One timer per page; running rows subscribe while mounted and update their own time text.
export function createClock(interval = 100): Clock {
  const listeners = new Set<ClockListener>();
  let timer: ReturnType<typeof setInterval> | undefined;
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
