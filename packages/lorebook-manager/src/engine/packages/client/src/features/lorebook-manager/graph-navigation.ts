export type GraphNavState = { history: string[]; index: number };

export function pushGraphHistory(prev: GraphNavState, ref: string): GraphNavState {
  if (prev.history[prev.index] === ref) return prev;
  const history = [...prev.history.slice(0, prev.index + 1), ref];
  return { history, index: history.length - 1 };
}

export function pruneGraphHistory(prev: GraphNavState, present: ReadonlySet<string>): GraphNavState {
  return prev.history.every((ref) => present.has(ref)) ? prev : { history: [], index: -1 };
}
