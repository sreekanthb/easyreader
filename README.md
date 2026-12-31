# EasyReader

EasyReader is an AI companion for reading scientific papers. Open a PDF, and an agent plans your reading, explains what you select, looks up the authors and references, and answers your questions while the paper stays in front of you.

It runs on your own computer and works with the AI account you already have.

## What it does

- **Reading plan:** a short summary, what to know first, and the order in which to read, as a graph or a list.
- **Explanations:** select a word or a passage to get an explanation, then ask for a simpler or deeper one, a diagram, or a follow-up.
- **Chat:** ask about the whole paper, for example "explain all the know-first concepts" or "write the method as code".
- **Authors and references:** who wrote the paper, what else they did, and what a cited work contributes. These lookups use web search if your AI provider offers it.
- **Library:** papers and answers are kept, and explanations can build on papers you read before.
- **Scanned papers:** your AI provider reads the pages as pictures, and you can then select their text.
- **Dark theme:** for the app and for the pages of the PDF.

## Install

You need:

- [Node.js](https://nodejs.org/) 24.24.0 or newer, or 26.15.1 or newer. Older 26.x versions have a [critical security hole](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability).
- A current browser.
- One of these AI accounts:
  - a ChatGPT plan
  - an OpenRouter account
  - an Anthropic API key
  - any OpenAI-compatible server, including one on your own computer

Then run:

```sh
git clone https://github.com/sreekanthb/easyreader.git
cd easyreader
npm start
```

There is nothing else to install or build.

1. Open the link that `npm start` prints. It contains a key that lets your browser in, so do not share it. After the first time, http://127.0.0.1:7272 is enough in the same browser.
2. Connect your AI account in **Settings** and choose the models.
3. Drop a PDF on the page.

To update, run `git pull` and start it again.

### Options

| Variable | Meaning | Default |
|---|---|---|
| `EASYREADER_PORT` | Port of the local server | `7272` |
| `EASYREADER_HOME` | Folder for papers, answers and credentials | `~/.easyreader` |

## Usage and cost

Requests go through your own AI account and count towards its limits or costs. Opening a new paper takes two requests: the reading plan and the authors. Every explanation, lookup and question takes one more. A scan takes one request per page; scans of more than 40 pages wait until you ask.

## Privacy and security

- **What stays with you:** papers, answers and credentials are stored in `~/.easyreader`, readable only by your user account. There is no EasyReader server and no tracking.
- **What is sent:** the text of a paper, or the pictures of a scan, your questions and the related notes go to the AI provider you connect. For authors, references and chat, the provider may also search the web, for example for names and titles.
- **Local only:** the server accepts connections from your own computer only, and only from a browser that opened the link with the key. Do not make it reachable from a network or the internet.
- **Untrusted papers:** a PDF or a web page can contain text meant to mislead the AI. EasyReader limits what this can do: scripts in PDFs do not run, requests that can search the web contain no text from your other papers, and links show where they lead. It cannot guarantee that an answer is right, so check what matters in the paper itself.

Found a security problem? Please report it privately under **Security → Report a vulnerability** on GitHub, not in a public issue.

## Development

Plain JavaScript without a framework or build step. The server has no dependencies; PDF.js is included in `web/vendor`.

```sh
npm ci      # only needed for the tests and to update PDF.js
npm test
```

| Folder | Content |
|---|---|
| `server/` | Local server: library (SQLite), context for the AI, sign-in, AI providers |
| `web/src/agent/` | The reading agent, in a web worker |
| `web/src/panel/` | The tabs beside the paper |
| `test/` | Tests; they use a mock AI and never contact a real one |

## License

EasyReader is released under the [MIT License](LICENSE).

It includes [PDF.js](https://mozilla.github.io/pdf.js/) by Mozilla under the Apache License 2.0, along with fonts and decoders under their own licenses; see the `LICENSE` files in `web/vendor`.

EasyReader is an independent project. It is not affiliated with or endorsed by OpenAI, Anthropic, OpenRouter or Mozilla.
