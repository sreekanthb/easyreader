export const $ = id => document.getElementById(id);

/**
 * Creates an element. `on…` props are listeners; null, undefined and false props and children are
 * skipped. String children become text nodes, so text from papers, models or the web is safe here.
 */
export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name in node && name !== 'list') node[name] = value;
    else node.setAttribute(name, value);
  }
  node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
  return node;
}

export const button = (label, onclick, props = {}) =>
  el('button', { type: 'button', onclick, ...props }, label);

/**
 * A link that opens in a new tab; anything but http(s) stays plain text. Models and web pages choose
 * the labels, so the host is always shown: a label may claim to lead somewhere else.
 */
export function externalLink(url, label = url) {
  const target = /^https?:\/\//i.test(url) ? URL.parse(url) : null;
  if (!target) return document.createTextNode(label);
  const text = label === url || label === target.host ? label : `${label} (${target.host})`;
  return el('a', { href: url, title: url, target: '_blank', rel: 'noopener noreferrer' }, text);
}
