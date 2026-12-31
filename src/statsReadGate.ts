const pendingStatsReads = new WeakSet<object>();

export function readStatsWithTimeout<T>(owner: object, read: () => Promise<T>, timeoutMs = 1_000): Promise<T> {
  if (pendingStatsReads.has(owner)) return Promise.reject(new Error("stats_read_pending"));
  pendingStatsReads.add(owner);

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("stats_timeout"));
    }, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1_000);
    const release = () => { pendingStatsReads.delete(owner); };
    Promise.resolve().then(read).then(value => {
      release();
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(value);
    }, error => {
      release();
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    });
  });
}
