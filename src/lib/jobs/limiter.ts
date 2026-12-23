/** Run at most `max` tasks at a time; the rest wait their turn in order. */
export function createLimiter(max: number) {
  let active = 0;
  const waiting: (() => void)[] = [];

  return async function limit<T>(task: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await task();
    } finally {
      // Hand the slot straight to the next in line, so nothing can jump in.
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
