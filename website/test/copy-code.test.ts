import { readFile } from 'node:fs/promises';
import { fromHtml } from 'hast-util-from-html';
import { describe, expect, it } from 'vitest';
import {
  clipboardWriter,
  copyText,
  createCopyController,
  type ClipboardWriter,
  type CodeNode,
  type CopyScheduler,
  type CopyView,
} from '../src/lib/copy-code.ts';

/** The structural shape of a hast node this test reads; no DOM library is needed. */
interface HastNode {
  type: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: readonly HastNode[];
}

function toCodeNode(node: HastNode): CodeNode {
  const children = (node.children ?? []).map(toCodeNode);
  const className = node.properties?.className;
  const classes = Array.isArray(className) ? className : [];
  return {
    textContent:
      node.type === 'text'
        ? (node.value ?? '')
        : children.map((child) => child.textContent ?? '').join(''),
    childNodes: children,
    classList: { contains: (token: string) => classes.includes(token) },
  };
}

function parse(html: string): CodeNode {
  return toCodeNode(fromHtml(html, { fragment: true }));
}

describe('copyText', () => {
  it('copies the homepage editor code without line numbers or markup', async () => {
    const page = await readFile(new URL('../src/pages/index.astro', import.meta.url), 'utf8');
    const markup = page.match(/<pre class="code-editor-code">[\s\S]*?<\/pre>/)?.[0];
    expect(markup).toBeDefined();
    expect(copyText(parse(markup ?? ''))).toBe(
      [
        "import { createApplication } from '@setu-ts/kernel';",
        "import { RuntimePlugin } from '@setu-ts/runtime';",
        '',
        'const app = createApplication({',
        '  plugins: [RuntimePlugin()],',
        '});',
        '',
        "app.router.get('/', (ctx) => {",
        "  return ctx.response.json({ message: 'Hello, World!' });",
        '});',
        '',
        'await app.start({ port: 3000 });',
      ].join('\n'),
    );
  });

  it('copies a normal block and removes exactly one trailing newline', () => {
    expect(copyText(parse('<pre><code>npm install @setu-ts/kernel\n</code></pre>'))).toBe(
      'npm install @setu-ts/kernel',
    );
    expect(copyText(parse('<pre><code>npm start\n\n</code></pre>'))).toBe('npm start\n');
    expect(copyText(parse('<pre><code>npm start</code></pre>'))).toBe('npm start');
  });
});

function fakeScheduler(): {
  scheduler: CopyScheduler;
  delays: number[];
  runPending(): void;
} {
  const pending = new Map<number, () => void>();
  const delays: number[] = [];
  let next = 1;
  return {
    scheduler: {
      schedule(callback: () => void, ms: number): () => void {
        const id = next;
        next += 1;
        delays.push(ms);
        pending.set(id, callback);
        return () => {
          pending.delete(id);
        };
      },
    },
    delays,
    runPending(): void {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback();
    },
  };
}

function recordingView(): { view: CopyView; labels: string[]; messages: string[] } {
  const labels: string[] = [];
  const messages: string[] = [];
  return {
    labels,
    messages,
    view: {
      setLabel(label: string): void {
        labels.push(label);
      },
      announce(message: string): void {
        messages.push(message);
      },
    },
  };
}

describe('createCopyController', () => {
  it('shows Copied for two seconds, announces once, then returns to Copy', async () => {
    const { view, labels, messages } = recordingView();
    const timers = fakeScheduler();
    const controller = createCopyController(view, () => Promise.resolve(), timers.scheduler);
    await controller.copy('x');
    expect(labels).toEqual(['Copied']);
    expect(messages).toEqual(['Code copied']);
    expect(timers.delays).toEqual([2000]);
    timers.runPending();
    expect(labels).toEqual(['Copied', 'Copy']);
  });

  it('shows Copy failed and announces the failure when the write rejects', async () => {
    const { view, labels, messages } = recordingView();
    const timers = fakeScheduler();
    const controller = createCopyController(
      view,
      () => Promise.reject(new Error('denied')),
      timers.scheduler,
    );
    await controller.copy('x');
    expect(labels).toEqual(['Copy failed']);
    expect(messages).toEqual(['Could not copy the code']);
    timers.runPending();
    expect(labels).toEqual(['Copy failed', 'Copy']);
  });

  it('fails cleanly when the clipboard is missing or throws', async () => {
    const missing = clipboardWriter(undefined);
    await expect(missing('x')).rejects.toThrow();
    const throwing = clipboardWriter({
      writeText(): Promise<void> {
        throw new Error('blocked');
      },
    });
    await expect(throwing('x')).rejects.toThrow('blocked');

    const { view, labels, messages } = recordingView();
    const timers = fakeScheduler();
    const controller = createCopyController(view, missing, timers.scheduler);
    await controller.copy('x');
    expect(labels).toEqual(['Copy failed']);
    expect(messages).toEqual(['Could not copy the code']);
  });

  it('a rapid second click owns the label; the stale first click changes nothing', async () => {
    const { view, labels, messages } = recordingView();
    const timers = fakeScheduler();
    let resolveFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    let calls = 0;
    const writer: ClipboardWriter = () => {
      calls += 1;
      return calls === 1 ? firstWrite : Promise.reject(new Error('denied'));
    };
    const controller = createCopyController(view, writer, timers.scheduler);
    const first = controller.copy('a');
    await controller.copy('b');
    expect(labels).toEqual(['Copy failed']);
    resolveFirst();
    await first;
    expect(labels).toEqual(['Copy failed']);
    expect(messages).toEqual(['Could not copy the code']);
    timers.runPending();
    expect(labels).toEqual(['Copy failed', 'Copy']);
  });
});

describe('page wiring', () => {
  it('Base.astro loads the copy-button script; no button exists in the markup', async () => {
    const base = await readFile(new URL('../src/layouts/Base.astro', import.meta.url), 'utf8');
    expect(base).toContain("from '../lib/copy-code'");
    expect(base).toContain('initCopyButtons()');
    const page = await readFile(new URL('../src/pages/index.astro', import.meta.url), 'utf8');
    expect(page).not.toContain('code-copy-button');
  });
});
