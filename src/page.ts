/** Runs inside the page. Turns what a reader would see into short markdown. */
export function readable(): string {
  const skip = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'TEMPLATE',
    'SVG',
    'CANVAS',
    'IFRAME',
    'NAV',
    'FOOTER',
    'ASIDE',
    'VIDEO',
    'AUDIO',
    'SELECT',
    'DIALOG',
  ]);
  const blocks = new Set([
    'P',
    'DIV',
    'SECTION',
    'ARTICLE',
    'MAIN',
    'UL',
    'OL',
    'TABLE',
    'BLOCKQUOTE',
    'FIGURE',
    'HEADER',
    'FORM',
    'DL',
    'DD',
    'DT',
    'FIELDSET',
    'BODY',
    'ADDRESS',
    'DETAILS',
    'SUMMARY',
  ]);
  const hidden = (el: Element) =>
    el.getAttribute('aria-hidden') === 'true' ||
    !(el as HTMLElement).checkVisibility?.({ visibilityProperty: true, opacityProperty: true });
  const inline = (text: string) => text.replace(/\s+/g, ' ');

  const walk = (node: Node): string => {
    if (node.nodeType === 3) return inline(node.textContent ?? '');
    if (node.nodeType !== 1) return '';
    const el = node as HTMLElement;
    const tag = el.tagName.toUpperCase();
    if (skip.has(tag) || hidden(el)) return '';
    const inside = () =>
      [...((el.shadowRoot ?? el).childNodes as unknown as Node[])].map(walk).join('');
    const heading = /^H([1-6])$/.exec(tag);
    if (heading) return `\n\n${'#'.repeat(Number(heading[1]))} ${inline(inside()).trim()}\n\n`;
    if (tag === 'BR') return '\n';
    if (tag === 'HR') return '\n\n---\n\n';
    if (tag === 'PRE') return `\n\n\`\`\`\n${el.innerText.trimEnd()}\n\`\`\`\n\n`;
    if (tag === 'CODE') return `\`${inline(el.textContent ?? '')}\``;
    if (tag === 'IMG') {
      const alt = inline(el.getAttribute('alt') ?? '').trim();
      return alt ? `[image: ${alt}]` : '';
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON') return '';
    if (tag === 'A') {
      const text = inline(inside()).trim();
      const { href } = el as HTMLAnchorElement;
      if (!text) return '';
      return /^https?:/.test(href) && href.length < 300 ? `[${text}](${href})` : text;
    }
    if (tag === 'LI') return `\n- ${inside().trim().replace(/\n+/g, '\n  ')}`;
    if (tag === 'TR') {
      const cells = [...el.children].map((cell) => inline(walk(cell)).trim());
      return cells.some(Boolean) ? `\n| ${cells.join(' | ')} |` : '';
    }
    return blocks.has(tag) ? `\n\n${inside()}\n\n` : inside();
  };

  const roots = [...document.querySelectorAll('main, [role=main], article')].filter(
    (el) => !el.parentElement?.closest('main, [role=main], article'),
  );
  const main = roots.map(walk).join('\n\n').trim();
  // Some pages put almost nothing in their main part.
  const text = main.length > 200 ? main : walk(document.body);
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+(?=\S)(?!- )/g, (space) => (space.length > 3 ? '\n' : space))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface PageSigns {
  password: boolean;
  frames: string[];
  text: string;
}

/** Runs inside the page. What it takes to tell a sign-in page or a check from the real thing. */
export function signs(): PageSigns {
  const seen = (el: Element) => (el as HTMLElement).checkVisibility?.() ?? true;
  return {
    password: [...document.querySelectorAll('input[type=password]')].some(seen),
    frames: [...document.querySelectorAll('iframe')].filter(seen).map((frame) => frame.src),
    text: (document.body?.innerText ?? '').slice(0, 2000),
  };
}
