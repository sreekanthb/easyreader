// A small, safe Markdown subset: everything it does not recognise stays text.
import { button, el, externalLink } from './dom.js';
import { attempt } from './ui.js';

const INLINE = new RegExp([
  /`([^`]+)`/,
  /\*\*(.+?)\*\*/,
  /(?<![\p{L}\p{N}*])\*(?!\s)([^*]+?)\*(?![\p{L}\p{N}])/,
  /(?<![\p{L}\p{N}_])_(?!\s)([^_]+)_(?![\p{L}\p{N}_])/,
  /\[([^\]]{1,300})\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/,
].map(pattern => pattern.source).join('|'), 'gu');

function inline(text) {
  const nodes = [];
  let end = 0;
  for (const match of text.matchAll(INLINE)) {
    if (match.index > end) nodes.push(text.slice(end, match.index));
    end = match.index + match[0].length;
    const [, code, bold, starred, underscored, label, url] = match;
    if (code !== undefined) nodes.push(el('code', {}, code));
    else if (bold !== undefined) nodes.push(el('strong', {}, inline(bold)));
    else if (url !== undefined) nodes.push(externalLink(url, label));
    else nodes.push(el('em', {}, inline(starred ?? underscored)));
  }
  if (end < text.length) nodes.push(text.slice(end));
  return nodes;
}

function codeBlock(language, code) {
  const copy = button('Copy', () => attempt(async () => {
    await navigator.clipboard.writeText(code);
    copy.textContent = 'Copied';
    setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
  }), { className: 'link', title: 'Copy the code' });
  return el('div', { className: 'code' },
    el('div', { className: 'code-line' }, el('span', {}, language), copy),
    el('pre', { tabIndex: 0 }, el('code', {}, code)));
}

const FENCE = /^(\s*)```\s*([^\s`]*)/;
const FENCE_END = /^\s*```\s*$/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const HEADING = /^#{1,4}\s+(.*)$/;
const ITEM = /^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/;

export function renderMarkdown(text) {
  const fragment = document.createDocumentFragment();
  const lines = text.split('\n');
  let paragraph = [];
  const flush = () => {
    if (paragraph.length > 0) fragment.append(el('p', {}, inline(paragraph.join(' '))));
    paragraph = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE.test(line)) {
      flush();
      const [, indent, language] = FENCE.exec(line);
      const code = [];
      // A block inside a list item is indented as a whole.
      while (++i < lines.length && !FENCE_END.test(lines[i])) {
        code.push(lines[i].startsWith(indent) ? lines[i].slice(indent.length) : lines[i]);
      }
      fragment.append(codeBlock(language, code.join('\n')));
    } else if (line.trim() === '') {
      flush();
    } else if (RULE.test(line)) {
      flush();
      fragment.append(el('hr'));
    } else if (HEADING.test(line)) {
      flush();
      fragment.append(el('h4', {}, inline(HEADING.exec(line)[1])));
    } else if (ITEM.test(line)) {
      flush();
      const number = ITEM.exec(line)[1];
      const items = [];
      for (; i < lines.length && lines[i].trim() !== '' && !FENCE.test(lines[i]); i++) {
        const item = ITEM.exec(lines[i]);
        if (item) items.push(item[2]);
        else if (/^\s/.test(lines[i])) items.push(`${items.pop()} ${lines[i].trim()}`);
        else break;
      }
      i--;
      fragment.append(el(number ? 'ol' : 'ul', { start: number && Number(number) },
        items.map(item => el('li', {}, inline(item)))));
    } else {
      paragraph.push(line.trim());
    }
  }
  flush();
  return fragment;
}
