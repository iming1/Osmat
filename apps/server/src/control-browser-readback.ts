interface BrowserElementLike {
  value?: unknown;
  nodeType?: number;
  nodeValue?: string | null;
  tagName?: string;
  childNodes?: ArrayLike<BrowserElementLike>;
}

/**
 * Reads the logical text value of a form control or contenteditable element.
 * Runs inside Playwright's page context; must remain self-contained with no outer references.
 */
export function readControlElementValue(element: BrowserElementLike): unknown {
  if ('value' in element) return element.value;
  const blockTags = new Set(['DIV', 'P', 'LI', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
  const isBlock = (node: BrowserElementLike) => node.nodeType === 1 && blockTags.has((node.tagName ?? '').toUpperCase());
  const collect = (container: BrowserElementLike): string[] => {
    const lines: string[] = [];
    let current = '';
    let hasCurrent = false;
    const visit = (nodes: BrowserElementLike[]) => {
      for (let i = 0; i < nodes.length; i++) {
        const child = nodes[i]!;
        if (child.nodeType === 3) {
          const text = (child.nodeValue ?? '').replace(/\r\n?/g, '\n');
          if (text) {
            current += text;
            hasCurrent = true;
          }
        } else if (child.nodeType === 1) {
          const tag = (child.tagName ?? '').toUpperCase();
          if (tag === 'BR') {
            let next: BrowserElementLike | undefined;
            for (let j = i + 1; j < nodes.length; j++) {
              if (nodes[j]!.nodeType === 3 && !nodes[j]!.nodeValue) continue;
              next = nodes[j];
              break;
            }
            if (!next || isBlock(next)) {
              hasCurrent = true;
            } else {
              lines.push(current);
              current = '';
              hasCurrent = true;
            }
          } else if (blockTags.has(tag)) {
            if (hasCurrent) {
              lines.push(current);
              current = '';
              hasCurrent = false;
            }
            const nested = collect(child);
            lines.push(...(nested.length ? nested : ['']));
          } else if (child.childNodes?.length) {
            visit(Array.from(child.childNodes));
          }
        }
      }
    };
    if (container.childNodes?.length) visit(Array.from(container.childNodes));
    if (hasCurrent) lines.push(current);
    return lines;
  };
  return collect(element).join('\n');
}
