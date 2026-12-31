webapp to read papers with AI.

while reading a scientific paper, user need not to know every concept in the paper, using AI he can easily learn about the

What features and UX of it makes the reading effortless and grasp the concepts in a agentic way.

Split view or One view everything is transient popup or side view.

Once the pdf is loaded, this reading agent has to plan the user reading, what are the references,
people who wrote it and what's their other works until now.
example: if am reading Back propagation applied to handwritten zip codes recognition,
if i select backpropagation, an explanation about it, and may be a AI generated diagram, and options to do further exploration steps.
if i select the person who's written the paper, his information should popup.


it's a webapp, opensource, MIT License.
user can login with his subscription account, this webapp acts as reading agent, firing request to llm to fetch and keep the information.
it should load the minimum information asynchronously and respond immediately.
Initialize this project, write it pure JS, webworkers and serviceworkers. quite efficient, these are the goals.

## Run it

Needs Node.js 24 or newer; there is nothing to install or build.

```sh
npm start
```

Open http://127.0.0.1:7272, connect an AI provider in Settings and drop a PDF on the page. You can use your ChatGPT plan, OpenRouter, an Anthropic API key, or any OpenAI-compatible server, including a local one.

Scanned papers work too: your AI provider reads the pages as pictures, one request per page, and you can then select their text. This needs a model that accepts images. Scans of up to 40 pages are read when you open them; longer ones wait until you ask.

Papers, explanations and credentials are stored on your computer, in `~/.readpaperswithai`; the text of a paper, or the pictures of a scan, go only to the AI provider you connect. Set `RPWA_HOME` or `RPWA_PORT` to use another folder or port.

To work on the code, run `npm install` once, then `npm test`.
