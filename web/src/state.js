const listeners = [];

export const state = {
  /** `{name}` while another paper is being opened, from the first click until `paper` is set; else null. */
  opening: null,
  /** The open paper, or null. */
  paper: null,
  /** `{tldr, steps, concepts, keyrefs, done, error}`, or null before there is a reading plan. */
  digest: null,
  /** `[{name, status, card, alsoIn, error}]` from the agent. */
  authors: [],
  /** Cards restored from the library when the paper was opened. */
  cards: [],
  /** Reference number → `{paperId, title}` for references that are stored papers. */
  inLibrary: {},
  /** Why the agent cannot work on this paper yet: `no_text` for a scan, or null. */
  notice: null,
  /** Reading a scan: `{total, missing, running, error}`; `missing` holds the pages without text. */
  scan: null,
  /** Connection status of the AI providers, or null until loaded. */
  providers: null,
};

/** Calls `listener(patch)` after every update; `patch` holds only what changed. */
export function subscribe(listener) {
  listeners.push(listener);
}

export function update(patch) {
  Object.assign(state, patch);
  for (const listener of listeners) listener(patch);
}
