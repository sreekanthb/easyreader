// What `npm start` runs. The server is loaded only after the check: older versions cannot even load it.
import os from 'node:os';
import path from 'node:path';
import { nodeProblem } from './node-version.mjs';

const problem = nodeProblem(process.versions.node);
if (problem) {
  console.error(problem);
  process.exit(1);
}

const { createApp, listen } = await import('./main.mjs');

const home = process.env.EASYREADER_HOME ?? path.join(os.homedir(), '.easyreader');
const port = Number(process.env.EASYREADER_PORT ?? 7272);
process.umask(0o077); // everything in the library is private
try {
  const app = createApp({ home });
  const { origin } = await listen(app, port);
  console.log(`EasyReader → ${origin}/?key=${app.ctx.accessKey}`);
} catch (error) {
  if (error.code !== 'EADDRINUSE') throw error;
  console.error(`Port ${port} is in use. Set EASYREADER_PORT to another port.`);
  process.exit(1);
}
