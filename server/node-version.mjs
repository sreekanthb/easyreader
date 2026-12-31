/** Why EasyReader must not run on this Node.js version, or null. Must agree with `engines` in package.json. */
export function nodeProblem(version) {
  const [major, minor, patch] = version.split('.').map(part => parseInt(part, 10));
  // The hole of the old 26 releases was also in the previews of 27 up to alpha 0.3.
  const hasHole = (major === 26 && (minor < 15 || (minor === 15 && patch < 1))) ||
    /^27\.0\.0-alpha\.0\.[0-3]\./.test(version);
  const isSafe = !hasHole && (major >= 26 || (major === 24 && minor >= 24));
  if (isSafe) return null;
  const reason = hasHole
    ? '\nIt has a critical security hole: ' +
      'https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability'
    : '';
  return `EasyReader does not run on Node.js ${version}.${reason}\n` +
    'Install Node.js 26.15.1 or newer, or 24.24.0 or a newer 24.x, from https://nodejs.org/ and try again.';
}
