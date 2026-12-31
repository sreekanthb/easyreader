/** What is still missing before the agent can work: `provider`, `models` or null. */
export function missingSetup(providers) {
  if (!providers?.active) return 'provider';
  const chosen = providers.models[providers.active];
  return chosen?.quick && chosen?.deep ? null : 'models';
}
