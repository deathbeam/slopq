export async function withSignal<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  function cancel(signal: NodeJS.Signals) {
    controller.abort(new Error(`Interrupted by ${signal}`));
  }
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    return await operation(controller.signal);
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
