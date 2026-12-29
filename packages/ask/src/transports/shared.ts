import { MAX_TIMER_MS } from '@broject/core';

/** Wire/capture ceiling independent of maxAnswerChars; the effective
 * capture budget is min(maxAnswerChars, MAX_CAPTURE). */
export const MAX_CAPTURE = 4 * 1024 * 1024;
export const MAX_DIAGNOSTIC = 16 * 1024;

/** A streaming capture may have retained trailing whitespace or only a
 * prefix; use the full trimmed length for both the cut and the marker. */
export function truncateAnswer(answer: string, maxChars: number, length = answer.length): string {
  const prefix = answer.slice(0, Math.min(length, maxChars));
  return length > prefix.length ? `${prefix}…[truncated ${length - prefix.length} chars]` : prefix;
}

/** Only this vocabulary crosses the event boundary, never an exception's message. */
export interface AskErrorInfo {
  errorClass:
    | 'ProcessExit'
    | 'ProcessIO'
    | 'Timeout'
    | 'Http'
    | 'McpTool'
    | 'McpProtocol'
    | 'Transport';
  exitCode?: number;
  signal?: NodeJS.Signals;
  httpStatus?: number;
}

export class TransportFailure extends Error {
  readonly info: AskErrorInfo;

  constructor(message: string, info: AskErrorInfo) {
    super(message);
    this.info = info;
  }
}

/** One timer for the entire operation, including initialization and response bodies. */
export async function withDeadline<T>(
  label: string,
  timeoutSec: number,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  const abortReason = () =>
    controller.signal.reason instanceof Error
      ? controller.signal.reason
      : new Error(String(controller.signal.reason));
  const deadline = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => {
        reject(abortReason());
      },
      {
        once: true,
      }
    );
  });
  const timer = setTimeout(
    () => {
      const error = new TransportFailure(`${label}: timed out after ${timeoutSec}s`, {
        errorClass: 'Timeout',
      });
      controller.abort(error);
    },
    Math.min(Math.ceil(timeoutSec * 1000), MAX_TIMER_MS)
  );
  try {
    // The loser of this race still rejects (an aborted run rejects after
    // the deadline won) — the explicit handler keeps that rejection
    // observed; the race verdict above carries the winner either way.
    const running = run(controller.signal);
    running.catch(() => undefined);
    return await Promise.race([running, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
