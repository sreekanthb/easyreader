/**
 * The comparison form of a name, term or title. Browser and server must agree on it:
 * cache keys, author matching and library links all depend on it.
 */
export function normalize(s) {
  return s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
