// An OpenAI-compatible server with canned answers.
// Tests import it; `node test/helpers/mock-llm.mjs 7399` runs it for a manual walkthrough.
import http from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SYSTEM } from '../../web/src/agent/prompts.js';

const EXPLANATION = `**Mock explanation** of the selected text.
---FOLLOWUPS---
Why does it matter?
How is it computed?
What are its limits?`;

const CHAT = `1. Mock answer about **the paper** (p.2):
   \`\`\`clojure
   (defn step [w g]
     (- w (* 0.1 g)))
   \`\`\`
2. Second point.
---FOLLOWUPS---
What is the learning rate?
Which data was used?
How large is the network?`;

const DIGEST = [
  { type: 'tldr', text: 'Mock summary of the paper.' },
  { type: 'step', title: 'Skim the abstract', why: 'Get the claim.', section: '1 Introduction', page: 1, minutes: 2 },
  { type: 'step', title: 'Study the method', why: 'See the kernel.', section: '2 Method', page: 2, minutes: 6 },
  { type: 'step', title: 'Check the results', why: 'Judge the error rate.', section: '3 Results', page: 2, minutes: 3 },
  { type: 'concept', term: 'backpropagation', gloss: 'Mock gloss.', prereq: true, page: 1 },
  { type: 'concept', term: 'weight sharing', gloss: 'One weight, many places.', prereq: false, page: 1 },
  { type: 'concept', term: 'kernel', gloss: 'A small window of weights.', prereq: false, page: 2 },
  { type: 'keyref', n: 1, why: 'The method this paper follows.' },
].map(record => JSON.stringify(record)).join('\n');

/** A scan of three pages, the last one blank; any other page is refused. */
const SCAN = {
  1: `100 40 300 50 P Mock Letters 1 (1999)
200 100 800 120 T Tiny Networks for
200 125 600 145 T Zip Code Digits
200 160 500 172 A Ada Example and Bob Sample
200 200 300 210 H 1 Introduction
200 220 800 232 - Learning with backpropa-
200 235 800 247 - gation scales to real images (LeCun 1989).
490 960 510 970 P 1`,
  2: `200 100 300 110 H References
200 120 800 132 R LeCun, Y. 1989. Backpropagation applied to handwritten zip
220 135 700 147 - code recognition. Neural Computation 1.
200 150 800 162 R Rumelhart, D. 1986. Learning representations. Nature 323.
490 960 510 970 P 2`,
  3: 'NONE',
};

const DIAGRAM = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500">' +
  '<rect width="800" height="500" fill="white"/>' +
  '<text x="40" y="60" font-size="20">Mock diagram</text></svg>';

function authorLines(user) {
  return [...user.matchAll(/^- (.+)$/gm)].map(([, name]) => JSON.stringify({
    type: 'author',
    name,
    fullName: name,
    affiliation: 'Mock [University](https://example.org/)',
    bio: 'Mock bio. ([example.org](https://example.org/a?b=1), [two](https://example.org/2))',
    notable: [{ title: 'Mock Classic', year: 1999 }],
    recent: [{ title: 'Mock Preprint', year: 2026 }],
    homepage: null,
    sources: [
      { title: `Profile of ${name}`, url: `https://example.org/${encodeURIComponent(name)}` },
      { title: 'Not a page', url: 'javascript:alert(1)' },
    ],
  })).join('\n');
}

/** The prompt of the task, which the reader's own instructions may follow. */
const taskOf = system => Object.values(SYSTEM).find(prompt => system.startsWith(prompt));

function answer(system, user) {
  switch (taskOf(system)) {
    case SYSTEM.explain:
    case SYSTEM.followup: return EXPLANATION;
    case SYSTEM.chat: return CHAT;
    case SYSTEM.digest: return DIGEST;
    case SYSTEM.authors: return authorLines(user);
    case SYSTEM.diagram: return DIAGRAM;
    case SYSTEM.scan: return SCAN[/^PAGE: (\d+)/.exec(user)[1]] ?? 'Sorry, I cannot read this.';
    default: return '**Mock Work**. Mock summary.';
  }
}

const textOf = ({ content }) =>
  (typeof content === 'string' ? content : content.find(part => 'text' in part).text);

function inFour(text) {
  const size = Math.ceil(text.length / 4);
  return [0, 1, 2, 3].map(i => text.slice(i * size, (i + 1) * size)).filter(Boolean);
}

async function sendResponses(body, send) {
  const text = answer(body.instructions, textOf(body.input.at(-1)));
  if (body.tools) send({ type: 'response.web_search_call.in_progress', item_id: 'ws_1' });
  for (const delta of inFour(text)) {
    send({ type: 'response.output_text.delta', delta });
    await sleep(10);
  }
  // Like the real service, which attaches no citations to JSON answers.
  const annotations = body.tools && taskOf(body.instructions) !== SYSTEM.authors
    ? [{ type: 'url_citation', url: 'https://example.org/source', title: 'Example source' }]
    : [];
  send({
    type: 'response.completed',
    response: { output: [{ type: 'message', content: [{ type: 'output_text', text, annotations }] }] },
  });
}

async function sendChat(body, send) {
  const [system, ...messages] = body.messages;
  for (const content of inFour(answer(system.content, textOf(messages.at(-1))))) {
    send({ choices: [{ delta: { content } }] });
    await sleep(10);
  }
  send('[DONE]');
}

export async function startMockLLM(port = 0) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'mock' }] }));
      return;
    }
    const stream = { '/v1/responses': sendResponses, '/v1/chat/completions': sendChat }[req.url];
    if (req.method !== 'POST' || !stream) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ url: req.url, headers: req.headers, body });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    await stream(body, event => {
      if (typeof event === 'string') res.write(`data: ${event}\n\n`);
      else res.write(`${event.type ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`);
    });
    res.end();
  });
  await new Promise(resolve => { server.listen(port, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
    requests,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { url } = await startMockLLM(Number(process.argv[2] ?? 0));
  console.log(`Mock LLM → ${url}/v1`);
}
