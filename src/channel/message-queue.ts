import type { TeamMessage, TeamMessageHandler } from "./types";

export interface MessageQueueOptions {
  /** Called when the message handler throws. Default: console.warn. */
  onHandlerError?: (msg: TeamMessage, error: Error) => void;
}

export interface MessageQueue {
  enqueue(msg: TeamMessage): void;
  length(): number;
  drain(): Promise<void>;
  stop(): void;
}

/**
 * Create a serial FIFO message queue.
 * Messages are processed one at a time, in FIFO order.
 */
export function createMessageQueue(
  handler: TeamMessageHandler,
  options?: MessageQueueOptions
): MessageQueue {
  const queue: TeamMessage[] = [];
  let processing: Promise<void> | null = null;
  let stopped = false;
  // A LIST of resolvers, not a single slot: concurrent drain() callers (parallel
  // tool calls, or the pre/post drains of one wait racing another wait) each
  // register their own resolver. A single slot kept only the LAST waiter, so
  // the first one never resolved (its await hung forever, taking the caller's
  // gate/finally cleanup with it).
  let drainResolvers: Array<() => void> = [];

  /** Wake every waiting drain() (queue empty / stopped / a processing round finished). */
  function notifyDrain(): void {
    if (drainResolvers.length === 0) return;
    const pending = drainResolvers;
    drainResolvers = [];
    for (const resolve of pending) resolve();
  }

  async function processAll(): Promise<void> {
    while (queue.length > 0 && !stopped) {
      const msg = queue.shift()!;
      try {
        await handler(msg);
      } catch (err) {
        options?.onHandlerError?.(msg, err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  function finalizeProcessing(): void {
    processing = null;
    // Notify drain that a processing round completed
    notifyDrain();
    // If more items were queued during processing, restart automatically
    if (queue.length > 0 && !stopped) {
      ensureProcessing();
    }
  }

  function ensureProcessing(): void {
    if (processing || stopped) return;
    // Use queueMicrotask to defer processing so enqueue returns first
    queueMicrotask(() => {
      if (processing || stopped) return;
      processing = processAll().finally(() => {
        finalizeProcessing();
      });
    });
  }

  return {
    enqueue(msg: TeamMessage): void {
      queue.push(msg);
      ensureProcessing();
    },

    length(): number {
      return queue.length;
    },

    drain(): Promise<void> {
      if (stopped) return Promise.resolve();

      const drainLoop = async (): Promise<void> => {
        // Wait for any in-flight processing
        if (processing) {
          await processing;
        }
        if (stopped) return;

        // Iteratively wait for processing cycles until queue is empty
        while (queue.length > 0 && !stopped) {
          await new Promise<void>((resolve) => {
            drainResolvers.push(resolve);
            // Re-check after registering: the queue may have drained (or the
            // queue stopped) between the loop condition and the push. Waking
            // ALL registered drains is correct here — the queue is empty for
            // every caller, so none of them needs to keep waiting.
            if (queue.length === 0 || stopped) notifyDrain();
          });
        }
      };
      return drainLoop();
    },

    stop(): void {
      stopped = true;
      // Wake up any waiting drain() so it can return
      notifyDrain();
    },
  };
}
