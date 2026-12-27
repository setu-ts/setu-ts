/** Page titles and window scrolling in the example full-stack project. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { run } from '../../../scripts/lib/run.ts';
import { REPO_ROOT } from '../../../packages/cli/test/fixtures/generated-project.ts';
import { withNodeServer } from '../../../packages/cli/test/fixtures/node-project.ts';
import { browserTempDir } from './harness.ts';
import { assertWindowShell } from './shell.ts';

const project = `${REPO_ROOT}/apps/full-stack`;
const email = 'browser@example.test';
let browser: Browser;

beforeAll(async () => {
  const built = await run('pnpm', ['run', 'build'], { cwd: project });
  expect(built.code, built.stdout + built.stderr).toBe(0);
  browser = await chromium.launch({
    channel: 'chromium',
    env: { ...process.env, TMPDIR: browserTempDir(process.cwd(), REPO_ROOT) },
  });
}, 900_000);

afterAll(async () => {
  await browser?.close();
});

async function drive(check: (page: Page, origin: string) => Promise<void>): Promise<void> {
  await withNodeServer(
    project,
    async (origin) => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(10_000);
        await check(page, origin);
      } finally {
        await context.close();
      }
    },
    { TMPDIR: browserTempDir(project, REPO_ROOT) },
  );
}

async function signIn(page: Page, origin: string): Promise<void> {
  await page.goto(`${origin}/login`, { waitUntil: 'networkidle' });
  await page.locator('[name=email]').fill(email);
  await page.locator('[name=password]').fill('example');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('**/products');
  await page.getByRole('heading', { name: /Products/ }).waitFor();
}

function titlesOf(html: string): string[] {
  return [...html.matchAll(/<title>([^<]*)<\/title>/g)].map((match) => match[1]!);
}

describe('full-stack page titles', () => {
  it.each([
    ['/', 'Welcome'],
    ['/login', 'Sign in'],
  ])('server HTML for %s has exactly one title: %s', async (path, title) => {
    await drive(async (page, origin) => {
      const response = await page.request.get(`${origin}${path}`);
      expect(response.status()).toBe(200);
      expect(titlesOf(await response.text())).toEqual([title]);
    });
  });

  it('server HTML for a signed-in page has exactly one title', async () => {
    await drive(async (page, origin) => {
      await signIn(page, origin);
      for (const [path, title] of [
        ['/products', 'Products'],
        ['/logout', 'Sign out'],
      ] as const) {
        const response = await page.goto(`${origin}${path}`);
        expect(response!.status()).toBe(200);
        expect(titlesOf(await response!.text())).toEqual([title]);
      }
    });
  });

  it('server HTML for an unknown URL has exactly one error title', async () => {
    await drive(async (page, origin) => {
      const response = await page.request.get(`${origin}/no-such-page`);
      expect(response.status()).toBe(404);
      expect(titlesOf(await response.text())).toEqual(['404 Not Found']);
    });
  });

  it('client navigation changes document.title', async () => {
    await drive(async (page, origin) => {
      await page.goto(origin, { waitUntil: 'networkidle' });
      expect(await page.title()).toBe('Welcome');
      await page.getByRole('link', { name: 'Sign in', exact: true }).click();
      await page.waitForURL('**/login');
      await page.waitForFunction(() => document.title === 'Sign in');
      expect(await page.title()).toBe('Sign in');
    });
  });
});

describe('full-stack window scrolling', () => {
  it('keeps the header and sidebar visible on a long page at desktop and mobile widths', async () => {
    await drive(async (page, origin) => {
      await signIn(page, origin);
      await assertWindowShell(page);
    });
  });

  it('restores the scroll position on Back and starts a new page at the top', async () => {
    await drive(async (page, origin) => {
      await signIn(page, origin);
      await page.goto(origin, { waitUntil: 'networkidle' });
      await page.addStyleTag({ content: '[data-slot=card] { min-height: 6000px; }' });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.evaluate(() => globalThis.scrollTo(0, 3000));
      expect(await page.evaluate(() => globalThis.scrollY)).toBeGreaterThanOrEqual(3000);
      await page
        .getByRole('navigation', { name: 'Application navigation' })
        .getByRole('link', { name: 'Products', exact: true })
        .click();
      await page.waitForURL('**/products');
      await page.getByRole('heading', { name: /Products/ }).waitFor();
      expect(await page.evaluate(() => globalThis.scrollY)).toBe(0);
      await page.goBack();
      await page.waitForURL('**/');
      await page.waitForFunction(() => globalThis.scrollY >= 2990);
      expect(await page.evaluate(() => globalThis.scrollY)).toBeGreaterThanOrEqual(2990);
    });
  });
});
