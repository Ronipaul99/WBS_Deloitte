const intervals = {
  'submission': ['click', 'post-received'],
  'receipt-to-verified-queue': ['post-received', 'verified-queue'],
  'receipt-to-running': ['post-received', 'running'],
  'queue-wait': ['verified-queue', 'running'],
  'generation': ['running', 'import-pending'],
  'import': ['import-pending', 'imported'],
  'review-load': ['imported', 'review-data-ready'],
  'review-render': ['review-data-ready', 'review-rendered'],
} as const;

type Phase = (typeof intervals)[keyof typeof intervals][number];

export class SummaryTiming {
  readonly startedAt = performance.now();
  private request?: string;
  private readonly times = new Map<Phase, number>();

  get requestId() {
    return this.request;
  }

  bindRequest(requestId: string) {
    this.request ??= requestId;
  }

  record(phase: Phase) {
    if (this.times.has(phase)) return;
    const now = performance.now();
    this.times.set(phase, now);
    const detail = { requestId: this.requestId };
    performance.mark(`wbs:summary:${phase}`, { startTime: now, detail });
    for (const [name, [from, to]] of Object.entries(intervals)) {
      if (to !== phase) continue;
      const start = this.times.get(from);
      if (start !== undefined) {
        performance.measure(`wbs:summary:observed-${name}`, { start, end: now, detail });
      }
    }
  }
}
