const WINDOW_MS = 60_000;

/** Sliding one-minute window per key. `take` resolves when a slot is free. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  async take(key: string, perMinute: number): Promise<void> {
    for (;;) {
      const t = this.now();
      const recent = (this.hits.get(key) ?? []).filter((h) => h > t - WINDOW_MS);
      if (recent.length < perMinute) {
        recent.push(t);
        this.hits.set(key, recent);
        return;
      }
      this.hits.set(key, recent);
      await this.sleep(Math.max(1, recent[0]! + WINDOW_MS - t));
    }
  }
}

/** Calendar date in America/Los_Angeles, the day Google's quotas and reports use. */
export function pacificDay(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}
