import { ApiError } from './apiClient';

export class PollingTimeoutError extends Error {
  constructor() {
    super('Waiting has paused. Check status to continue observing the same request.');
  }
}

interface LastObservation<T> {
  value: T;
  observedAt: number;
}

export type ObservationState<T> =
  | { phase: 'waiting' }
  | { phase: 'observing' | 'terminal'; last: LastObservation<T> }
  | { phase: 'reconnecting'; last: LastObservation<T> | null; retryInMs: number }
  | { phase: 'access-failure' | 'lookup-required'; error: unknown };

interface CommonPollOptions<T> {
  signal: AbortSignal;
  request: (signal: AbortSignal) => Promise<T>;
  isTerminal: (value: T) => boolean;
  initialIntervalMs?: number;
  maxIntervalMs?: number;
  onUpdate?: (value: T) => void;
}

interface Observation<T> {
  /** Check response shape and identity against the scope captured at subscription. */
  accepts: (value: T) => boolean;
  onState: (state: ObservationState<T>) => void;
  /** A refresh event wakes a scheduled read. Events during an active read coalesce into that read. */
  scheduling?: { events: EventTarget; paused: () => boolean };
}

export type PollOptions<T> = CommonPollOptions<T> & (
  | { observation?: undefined; timeoutMs?: number }
  | { observation: Observation<T>; timeoutMs?: never }
);

function wait(ms: number | null, signal: AbortSignal, wake?: EventTarget): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      if (timer !== null) window.clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      wake?.removeEventListener('refresh', finish);
    };
    const finish = () => {
      cleanup();
      resolve();
    };
    const aborted = () => {
      cleanup();
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    const timer = ms === null ? null : window.setTimeout(finish, ms);
    if (signal.aborted) aborted();
    else {
      signal.addEventListener('abort', aborted, { once: true });
      wake?.addEventListener('refresh', finish);
    }
  });
}

/** Settle on abort even if a request resolves late, and release the listener immediately. */
async function readUntilAborted<T>(request: CommonPollOptions<T>['request'], signal: AbortSignal) {
  signal.throwIfAborted();
  let stop: () => void;
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    return await Promise.race([aborted, request(signal)]);
  } finally {
    signal.removeEventListener('abort', stop!);
  }
}

class ReadTimeoutError extends Error {}

async function readObservation<T>(request: CommonPollOptions<T>['request'], lifetime: AbortSignal) {
  lifetime.throwIfAborted();
  const read = new AbortController();
  const cancel = () => read.abort(lifetime.reason);
  lifetime.addEventListener('abort', cancel, { once: true });
  const deadline = window.setTimeout(() => read.abort(new ReadTimeoutError()), 15_000);
  try {
    return await readUntilAborted(request, read.signal);
  } finally {
    window.clearTimeout(deadline);
    lifetime.removeEventListener('abort', cancel);
  }
}

function isTransientReadError(error: unknown) {
  if (error instanceof ApiError) return [408, 429, 500, 502, 503, 504].includes(error.status);
  return error instanceof ReadTimeoutError || error instanceof TypeError
    || (error instanceof DOMException && error.name === 'NetworkError');
}

async function observeResource<T>(options: CommonPollOptions<T>, observation: Observation<T>): Promise<T> {
  const { signal, request, initialIntervalMs = 800, maxIntervalMs = 4_000 } = options;
  let interval = initialIntervalMs;
  let backoff = initialIntervalMs;
  let last: LastObservation<T> | null = null;
  signal.throwIfAborted();
  observation.onState({ phase: 'waiting' });
  while (true) {
    while (observation.scheduling?.paused()) {
      await wait(null, signal, observation.scheduling.events);
    }
    let value: T;
    try {
      value = await readObservation(request, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!isTransientReadError(error)) {
        const denied = error instanceof ApiError && (error.status === 401 || error.status === 403);
        observation.onState({ phase: denied ? 'access-failure' : 'lookup-required', error });
        throw error;
      }
      const serverDelay = error instanceof ApiError ? (error.retryAfterSeconds ?? 0) * 1000 : 0;
      backoff = Math.min(30_000, backoff * 2);
      const retryInMs = Math.max(serverDelay, Math.round(backoff * (0.5 + Math.random() * 0.5)));
      observation.onState({ phase: 'reconnecting', last, retryInMs });
      // Browser timers use signed 32-bit delays. Honor even longer Retry-After values.
      let remaining = serverDelay;
      while (remaining > 2_147_483_647) {
        await wait(2_147_483_647, signal);
        remaining -= 2_147_483_647;
      }
      if (remaining > 0) await wait(remaining, signal);
      if (retryInMs > serverDelay) await wait(retryInMs - serverDelay, signal, observation.scheduling?.events);
      continue;
    }
    signal.throwIfAborted();
    if (!observation.accepts(value)) {
      const error = new Error('The response no longer matches the observed workflow. Reload its saved state.');
      observation.onState({ phase: 'lookup-required', error });
      throw error;
    }
    last = { value, observedAt: Date.now() };
    const terminal = options.isTerminal(value);
    observation.onState({ phase: terminal ? 'terminal' : 'observing', last });
    signal.throwIfAborted();
    options.onUpdate?.(value);
    if (terminal) return value;
    backoff = initialIntervalMs;
    await wait(interval, signal, observation.scheduling?.events);
    interval = Math.min(Math.round(interval * 1.5), maxIntervalMs);
  }
}

export async function pollResource<T>(options: PollOptions<T>): Promise<T> {
  if (options.observation) return observeResource(options, options.observation);
  const {
    signal,
    request,
    isTerminal,
    timeoutMs = 120_000,
    initialIntervalMs = 800,
    maxIntervalMs = 4_000,
    onUpdate,
  } = options;
  const controller = new AbortController();
  const aborted = () => controller.abort(signal.reason);
  if (signal.aborted) aborted();
  else signal.addEventListener('abort', aborted, { once: true });
  const deadline = window.setTimeout(() => controller.abort(new PollingTimeoutError()), timeoutMs);
  let interval = initialIntervalMs;
  const active = controller.signal;
  try {
    while (!active.aborted) {
      const value = await readUntilAborted(request, active);
      if (active.aborted) throw active.reason;
      onUpdate?.(value);
      if (isTerminal(value)) return value;
      await wait(interval, active);
      interval = Math.min(Math.round(interval * 1.5), maxIntervalMs);
    }
    throw active.reason;
  } finally {
    window.clearTimeout(deadline);
    signal.removeEventListener('abort', aborted);
  }
}
