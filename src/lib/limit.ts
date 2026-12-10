/** Runs at most `max` of the given tasks at once; the rest wait their turn in order. */
export function createLimiter(max: number) {
  let running = 0;
  const queue: (() => void)[] = [];
  const next = () => {
    if (running >= max) return;
    const start = queue.shift();
    if (start) { running++; start(); }
  };
  return <T,>(task: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    queue.push(() => task().then(resolve, reject).finally(() => { running--; next(); }));
    next();
  });
}
