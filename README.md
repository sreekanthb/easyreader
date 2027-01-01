# EasyReader

EasyReader is an AI companion for reading scientific papers, books and other PDFs. Open one, and an agent plans your reading, explains what you select, looks up the authors and references, and answers your questions while the page stays in front of you.

It runs on your own computer and works with the AI account you already have.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/plan-dark.webp">
  <img src="docs/images/plan-light.webp" alt="A paper on the left; on the right its reading plan as a graph, from what to know first to the reading steps" width="100%">
</picture>

## What it does

<table>
  <tr>
    <td width="50%" valign="top">
      <b>Explain what you select</b><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/explain-dark.webp">
        <img src="docs/images/explain-light.webp" alt="An explanation of a selected term, with buttons for a simpler or deeper one">
      </picture>
    </td>
    <td width="50%" valign="top">
      <b>Turn it into a diagram</b><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/diagram-dark.webp">
        <img src="docs/images/diagram-light.webp" alt="A diagram drawn by the AI for the selected term">
      </picture>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <b>Ask about the whole paper or book</b><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/chat-dark.webp">
        <img src="docs/images/chat-light.webp" alt="A question in the chat, answered with a short code snippet">
      </picture>
    </td>
    <td width="50%" valign="top">
      <b>Import a PDF from its link</b><br>
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/import-dark.webp">
        <img src="docs/images/import-light.webp" alt="The dialog that imports a PDF from a web address">
      </picture>
    </td>
  </tr>
</table>

- **Papers, books and more:** open any PDF up to 100 MB. For a long book, the reading plan is based on the opening part and the chapter headings; explanations work on every page, and a question brings in the passages that match its words. E-books must be PDFs; EPUB is not supported.
- **Reading plan:** a short summary, what to know first, and the order in which to read, as a graph or a list.
- **Explanations:** select a word or a passage to get an explanation, then ask for a simpler or deeper one, a diagram, or a follow-up.
- **Chat:** ask about the whole paper or book, for example "explain all the know-first concepts" or "write the method as code".
- **Authors and references:** who wrote it, what else they did, and what a cited work contributes. These lookups use web search if your AI provider offers it.
- **Import from URL:** paste a link to a PDF or to the page of a paper, for example on arXiv.
- **Your instructions:** in **Settings**, tell the agent how to answer you, for example for a beginner or in another language.
- **Library:** your PDFs and answers are kept, and explanations can build on what you read before.
- **Scanned pages:** your AI provider reads them as pictures, and you can then select their text.
- **Dark theme:** for the app and for the pages of the PDF.

## Install

You need:

- [Node.js](https://nodejs.org/) 26.15.1 or newer, or 24.24.0 or a newer 24.x. `npm start` refuses other versions, because of security holes such as [this critical one](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability).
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
3. Drop a PDF on the page, or import one from its link.

To update, run `git pull` and start it again.

### Install with a coding agent

Or let Claude Code, Codex, Cursor or a similar tool do it. Paste this in:

```text
Install and start EasyReader from https://github.com/sreekanthb/easyreader.
1. Run "node --version". It must be 24.24.0 or a newer 24.x, or 26.15.1 or newer. If it is not, ask me before you install or update Node.js.
2. Clone the repository and run "npm start" inside it, in the background: it keeps running. Nothing needs to be installed or built first.
3. Wait for the line with the link to 127.0.0.1, then open that whole link in my browser. It contains a private key, so do not post or share it.
4. Stop there. I sign in to my AI account myself in Settings; do not ask me for passwords or API keys.
```

### Options

| Variable | Meaning | Default |
|---|---|---|
| `EASYREADER_PORT` | Port of the local server | `7272` |
| `EASYREADER_HOME` | Folder for PDFs, answers and credentials | `~/.easyreader` |

## Usage and cost

Requests go through your own AI account and count towards its limits or costs. Opening a new PDF takes two requests: the reading plan and the authors. Every explanation, lookup and question takes one more. A scan takes one request per page; scans of more than 40 pages wait until you ask.

## Privacy and security

- **What stays with you:** PDFs, answers and credentials are stored in `~/.easyreader`, readable only by your user account. There is no EasyReader server and no tracking.
- **What is sent:** the text of what you read, or the pictures of a scan, your questions, your instructions and the related notes go to the AI provider you connect. For authors, references and chat, the provider may also search the web, for example for names and titles.
- **Import from URL:** your computer downloads the PDF directly from the website you name. Addresses inside private networks are refused.
- **Local only:** the server accepts connections from your own computer only, and only from a browser that opened the link with the key. Do not make it reachable from a network or the internet.
- **Untrusted files:** a PDF or a web page can contain text meant to mislead the AI. EasyReader limits what this can do: scripts in PDFs do not run, requests that can search the web contain no text from your other papers, and links show where they lead. It cannot guarantee that an answer is right, so check what matters in the original.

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

The paper in the screenshots is [VL-JEPA: Joint Embedding Predictive Architecture for Vision-language](https://arxiv.org/abs/2512.10942) by Delong Chen et al., licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

EasyReader is an independent project. It is not affiliated with or endorsed by OpenAI, Anthropic, OpenRouter or Mozilla.
