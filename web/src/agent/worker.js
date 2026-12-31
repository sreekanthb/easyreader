import { api, stream } from '../api.js';
import { serveAgent } from './rpc.js';
import { createTasks } from './tasks.js';

const push = (type, payload) => self.postMessage({ push: type, payload });

serveAgent(self, createTasks({ api, stream, push }));
