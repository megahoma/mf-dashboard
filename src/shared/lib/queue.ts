export function createSerialQueue() {
  let chain: Promise<void> = Promise.resolve();
  return function run<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal) {
      return new Promise<T>((resolve, reject) => {
        signal.throwIfAborted();
        const cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
        const start = async () => {
          signal.removeEventListener("abort", cancel);
          if (signal.aborted) return;
          try {
            resolve(await work());
          } catch (error) {
            reject(error);
          }
        };
        chain = chain.then(start, start);
      });
    }
    const runPromise = chain.then(work, work);
    chain = runPromise.then(
      () => undefined,
      () => undefined,
    );
    return runPromise;
  };
}

export function createKeyedLock() {
  const chains = new Map<string, Promise<void>>();
  return function run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = chains.get(key) ?? Promise.resolve();
    const runPromise = previous.then(work, work);
    const release = () => {
      if (chains.get(key) === tail) chains.delete(key);
    };
    const tail = runPromise.then(release, release);
    chains.set(key, tail);
    return runPromise;
  };
}
