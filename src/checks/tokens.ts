/** ASCII-only lower-casing: unlike toLowerCase it never changes the length, so positions stay valid. */
export function asciiLower(text: string): string {
  return text.replace(/[A-Z]+/g, (s) => s.toLowerCase());
}

const isSpace = (c: string | undefined) => c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f';

export interface Tag {
  name: string;
  closing: boolean;
  attrs: Record<string, string>;
  /** Contents of elements whose content is not markup (script, style, title…). */
  raw: string | null;
  /** Text between the previous tag and this one. */
  before: string;
}

/**
 * Elements whose content must not be read as tags. noscript is here because
 * Google renders pages with JavaScript on, where its content is inert.
 */
const RAW = new Set(['script', 'style', 'template', 'textarea', 'noscript', 'title', 'iframe', 'xmp']);

/**
 * Walks the tags of an HTML document in one pass. Every step moves forward,
 * so the cost is linear in the size of the input whatever it contains: the
 * page comes from a stranger's server and this runs on the main thread.
 */
export function* scanTags(html: string): Generator<Tag> {
  const low = asciiLower(html);
  let i = 0;
  let textFrom = 0;
  for (;;) {
    const lt = html.indexOf('<', i);
    if (lt < 0) return;
    if (low.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end < 0) return;
      i = textFrom = end + 3;
      continue;
    }
    const closing = html[lt + 1] === '/';
    let p = lt + (closing ? 2 : 1);
    const nameFrom = p;
    if (!/[a-z]/.test(low[p] ?? '')) {
      i = lt + 1;
      continue;
    }
    while (p < html.length && !isSpace(html[p]) && html[p] !== '>' && html[p] !== '/') p++;
    const name = low.slice(nameFrom, p);
    const attrs: Record<string, string> = {};
    for (;;) {
      while (isSpace(html[p]) || html[p] === '/') p++;
      if (p >= html.length) return; // cut off inside a tag
      if (html[p] === '>') break;
      const from = p;
      p++; // a leading "=" is part of the name
      while (p < html.length && !isSpace(html[p]) && html[p] !== '>' && html[p] !== '/' && html[p] !== '=') p++;
      const key = low.slice(from, p);
      while (isSpace(html[p])) p++;
      let value = '';
      if (html[p] === '=') {
        p++;
        while (isSpace(html[p])) p++;
        const quote = html[p];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, p + 1);
          if (end < 0) return;
          value = html.slice(p + 1, end);
          p = end + 1;
        } else {
          const start = p;
          while (p < html.length && !isSpace(html[p]) && html[p] !== '>') p++;
          value = html.slice(start, p);
        }
      }
      if (!Object.hasOwn(attrs, key)) attrs[key] = value;
    }
    const before = html.slice(textFrom, lt);
    i = p + 1;
    let raw: string | null = null;
    if (!closing && RAW.has(name)) {
      const end = low.indexOf(`</${name}`, i);
      if (end < 0) return; // never closed: a browser reads the rest of the file as its content
      raw = html.slice(i, end);
      i = end;
    }
    textFrom = i;
    yield { name, closing, attrs, raw, before };
  }
}
