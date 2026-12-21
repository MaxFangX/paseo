// PATCH(expand-latest-reasoning): fork-only module.
//
// With reasoning expansion on "latestTurn", a call opens by default only in the latest turn. When
// a new turn starts, the older calls fall back to collapsed, except those the reader opened or
// closed by hand: the expansion store (expansion.ts) keeps a hand-set state over any default.

type Listener = () => void;

/** The latest turn's default open state for one agent's expansion store. */
export function createLatestTurnDefaults(
  callListeners: ReadonlyMap<string, ReadonlySet<Listener>>,
) {
  /** The latest turn's item ids; null while every turn keeps its default. */
  let latest: ReadonlySet<string> | null = null;

  function opensByDefault(callId: string, defaultExpanded: boolean): boolean {
    return defaultExpanded && (latest === null || latest.has(callId));
  }

  return {
    opensByDefault,
    /** Sets the latest turn, and notifies the calls whose default it changes. */
    setLatestTurn(next: ReadonlySet<string> | null) {
      const previous = latest;
      if (next === previous) return;
      latest = next;
      for (const [callId, listeners] of callListeners) {
        if (previous !== null && next !== null && previous.has(callId) === next.has(callId)) {
          continue;
        }
        for (const listener of listeners) listener();
      }
    },
  };
}
