/**
 * Copy buttons for the site's code blocks. Text extraction and the button state
 * machine do not use the DOM, so they are tested without one; initCopyButtons wires them
 * to the page. No button exists without JavaScript.
 */

/** A read-only node shape that real DOM nodes and plain test fixtures both satisfy. */
export interface CodeNode {
  readonly textContent: string | null;
  readonly childNodes: ArrayLike<CodeNode>;
  readonly classList?: { contains(token: string): boolean };
}

function hasClass(node: CodeNode, token: string): boolean {
  return node.classList?.contains(token) === true;
}

function collectLines(node: CodeNode, lines: CodeNode[]): void {
  for (let index = 0; index < node.childNodes.length; index += 1) {
    const child = node.childNodes[index];
    if (hasClass(child, 'line')) lines.push(child);
    else collectLines(child, lines);
  }
}

function lineText(line: CodeNode): string {
  let text = '';
  for (let index = 0; index < line.childNodes.length; index += 1) {
    const child = line.childNodes[index];
    if (!hasClass(child, 'line-number')) text += child.textContent ?? '';
  }
  return text;
}

/** The exact clipboard text of a code block: no line numbers, one trailing newline removed. */
export function copyText(pre: CodeNode): string {
  const lines: CodeNode[] = [];
  collectLines(pre, lines);
  const parts = lines.length > 0 ? lines.map(lineText) : [pre.textContent ?? ''];
  return parts.join('\n').replace(/\n$/, '');
}

/** What one button shows, and what the shared live region announces. */
export interface CopyView {
  setLabel(label: string): void;
  announce(message: string): void;
}

/** A cancellable delay, injected so tests control time. */
export interface CopyScheduler {
  schedule(callback: () => void, ms: number): () => void;
}

/** Writes text to the clipboard; rejects when copying is unavailable or fails. */
export type ClipboardWriter = (text: string) => Promise<void>;

/** One button's copy attempts: drives the label and the announcement across rapid clicks. */
export interface CopyController {
  copy(text: string): Promise<void>;
}

/** How long the result label stays before the button returns to Copy. */
export const COPY_RESET_MS = 2000;

/** Builds a clipboard writer that rejects when the clipboard API is absent or throws. */
export function clipboardWriter(
  clipboard: { writeText(text: string): Promise<void> } | undefined,
): ClipboardWriter {
  return (text: string): Promise<void> => {
    if (!clipboard) return Promise.reject(new Error('Clipboard unavailable'));
    try {
      return clipboard.writeText(text);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('Clipboard failed'));
    }
  };
}

/** Creates the state machine for one button; a stale attempt never changes the label. */
export function createCopyController(
  view: CopyView,
  write: ClipboardWriter,
  scheduler: CopyScheduler,
): CopyController {
  let generation = 0;
  let cancelReset: (() => void) | undefined;

  function settle(started: number, label: string, message: string): void {
    if (started !== generation) return;
    view.setLabel(label);
    view.announce(message);
    cancelReset = scheduler.schedule(() => {
      if (started === generation) view.setLabel('Copy');
    }, COPY_RESET_MS);
  }

  return {
    async copy(text: string): Promise<void> {
      generation += 1;
      const started = generation;
      cancelReset?.();
      try {
        await write(text);
        settle(started, 'Copied', 'Code copied');
      } catch {
        settle(started, 'Copy failed', 'Could not copy the code');
      }
    },
  };
}

/** Adds a copy button to every prose, install and editor code block on the page. */
export function initCopyButtons(): void {
  const status = document.createElement('div');
  status.className = 'visually-hidden';
  status.setAttribute('role', 'status');
  document.body.appendChild(status);

  let clipboard: { writeText(text: string): Promise<void> } | undefined;
  try {
    clipboard = navigator.clipboard;
  } catch {
    clipboard = undefined;
  }
  const write = clipboardWriter(clipboard);
  const scheduler: CopyScheduler = {
    schedule(callback: () => void, ms: number): () => void {
      const handle = setTimeout(callback, ms);
      return () => clearTimeout(handle);
    },
  };

  const blocks = document.querySelectorAll<HTMLPreElement>(
    '.prose pre, .install pre, .code-editor pre',
  );
  for (const pre of blocks) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'code-copy-button';
    button.textContent = 'Copy';
    button.setAttribute('aria-label', 'Copy code');

    const titlebar = pre.closest('.code-editor')?.querySelector('.code-editor-titlebar');
    if (titlebar) {
      titlebar.appendChild(button);
    } else {
      const wrapper = document.createElement('div');
      wrapper.className = 'code-copy';
      pre.replaceWith(wrapper);
      wrapper.append(pre, button);
    }

    const controller = createCopyController(
      {
        setLabel(label: string): void {
          button.textContent = label;
          button.setAttribute('aria-label', label === 'Copy' ? 'Copy code' : label);
        },
        announce(message: string): void {
          status.textContent = message;
        },
      },
      write,
      scheduler,
    );
    button.addEventListener('click', () => {
      // Emptied first: a region that already holds the same text announces nothing.
      status.textContent = '';
      void controller.copy(copyText(pre));
    });
  }
}
