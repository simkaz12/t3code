import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";

/**
 * Keys of the copies that moved threads left behind, where this client also lists the thread
 * they continue as. The two are one conversation, so lists show only where it continues. A copy
 * whose continuation the client cannot list stays, and opening it follows the move, unless
 * `movedCopyKeysAtom` dropped it because the continuation was archived or deleted.
 */
export function movedThreadCopyKeys(
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id"> & {
      readonly handoff?: EnvironmentThreadShell["handoff"];
    }
  >,
): ReadonlySet<string> {
  const departed: Array<{ readonly key: string; readonly continuesAs: string }> = [];
  for (const thread of threads) {
    if (thread.handoff?.state === "departed") {
      departed.push({
        key: threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
        continuesAs: threadKey({
          environmentId: thread.handoff.environmentId,
          threadId: thread.handoff.threadId,
        }),
      });
    }
  }
  if (departed.length === 0) return new Set();
  const listed = new Set(
    threads.map((thread) =>
      threadKey({ environmentId: thread.environmentId, threadId: thread.id }),
    ),
  );
  return new Set(departed.flatMap((copy) => (listed.has(copy.continuesAs) ? [copy.key] : [])));
}
