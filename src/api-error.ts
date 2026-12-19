import { setTimeout as wait } from 'node:timers/promises';

/** Shopify or Razorpay could not be reached, or refused the request. */
export class ApiError extends Error {
  /** Missing when there was no answer at all. */
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }

  get isSlowDown() {
    return this.status === 429 || this.status === 430;
  }
}

/** Tries again after each wait, but only while the API says "slow down". */
export async function withBackoff<Result>(waitsMs: number[], run: () => Promise<Result>) {
  for (const ms of waitsMs) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof ApiError && error.isSlowDown)) throw error;
      await wait(ms);
    }
  }
  return run();
}

/** Looked up on each call, so tests can replace `fetch`. */
export const fetchWithin =
  (ms: number) =>
  (url: string, init?: RequestInit): Promise<Response> =>
    fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
