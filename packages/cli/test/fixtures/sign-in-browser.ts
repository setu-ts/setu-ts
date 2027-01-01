/**
 * Drives the ready-made sign-in of a generated project the way a browser without
 * JavaScript does: forms, cookies and CSRF tokens, over real sockets.
 *
 * Every request names its loopback source address, because the login limit counts
 * signed-out callers by address and `fetch` cannot choose one.
 *
 * @module
 */
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import process from 'node:process';
import { expect } from 'vitest';
import { unusedPort } from './generated-project.ts';

/** One response of the running project, read to the end. */
export interface Fetched {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
}

/** A cookie and its CSRF token, as a browser holds them between requests. */
export interface Session {
  readonly cookie: string;
  readonly token: string;
}

/** The session cookie's name the session plugin ships as its default. */
export const SESSION_COOKIE = 'setu_session=';

/** Fetches the server from a fixed loopback source; redirects are not followed. */
export function fetchFrom(
  source: string,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      url,
      { method: init.method, headers: init.headers, localAddress: source },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => {
          const pairs: [string, string][] = [];
          for (const [name, values] of Object.entries(response.headers)) {
            for (const value of Array.isArray(values) ? values : [values]) {
              if (value !== undefined) pairs.push([name, value]);
            }
          }
          resolve({
            status: response.statusCode ?? 0,
            headers: new Headers(pairs),
            text: Buffer.concat(chunks).toString(),
          });
        });
      },
    );
    request.once('error', reject);
    if (init.body !== undefined) request.write(init.body);
    request.end();
  });
}

/** The session cookie a response set, as the browser stores it. */
export function sessionCookieOf(response: Fetched): string {
  const line = response.headers.getSetCookie().find((cookie) => cookie.startsWith(SESSION_COOKIE));
  return line === undefined ? '' : (line.split(';', 1)[0] ?? '');
}

/** The CSRF token of the first form in a page, or an empty string. */
export function csrfTokenIn(html: string): string {
  return /name="_csrf"\s+value="([^"]+)"/.exec(html)?.[1] ?? '';
}

/** A first visit: the cookie and CSRF token the login page hands out. */
export async function anonymousSession(origin: string, source: string): Promise<Session> {
  const page = await fetchFrom(source, `${origin}/login`);
  expect(page.status, page.text).toBe(200);
  const token = csrfTokenIn(page.text);
  expect(token, 'GET /login rendered no _csrf field').not.toBe('');
  const cookie = sessionCookieOf(page);
  expect(cookie, 'GET /login set no session cookie').not.toBe('');
  return { cookie, token };
}

/** Posts a form the way a browser without JavaScript does. */
export async function postForm(
  origin: string,
  source: string,
  path: string,
  fields: Record<string, string>,
  cookie = '',
): Promise<Fetched> {
  return await fetchFrom(source, origin + path, {
    method: 'POST',
    headers: {
      ...(cookie === '' ? {} : { cookie }),
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(fields).toString(),
  });
}

/** Signs a visitor in through the login form and answers the response. */
export async function signIn(
  origin: string,
  source: string,
  session: Session,
  email: string,
  password: string,
): Promise<Fetched> {
  return await postForm(
    origin,
    source,
    '/login',
    { email, password, _csrf: session.token },
    session.cookie,
  );
}

/** The CSRF token and cookie a session sees on the login page now. */
export async function freshSession(
  origin: string,
  source: string,
  cookie: string,
): Promise<Session> {
  const page = await fetchFrom(source, `${origin}/login`, { headers: { cookie } });
  expect(page.status, page.text).toBe(200);
  const token = csrfTokenIn(page.text);
  expect(token, 'the login page rendered no _csrf field').not.toBe('');
  return { cookie: sessionCookieOf(page) || cookie, token };
}

/** Runs a command inside the project and collects its output. */
export function runInProject(
  project: string,
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<{ readonly code: number; readonly output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: project,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? 1, output }));
  });
}

/** Runs `user:add` with the password on standard input, as the guide says. */
export function runUserAdd(
  project: string,
  email: string,
  password: string,
): Promise<{ readonly code: number; readonly output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', '--silent', 'user:add', '--', email], {
      cwd: project,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    // A refusal exits before the password is read: the closed pipe is not a fault.
    child.stdin.on('error', () => {});
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? 1, output }));
    child.stdin.end(`${password}\n`);
  });
}

/** A generated project's production server. */
export interface ProjectServer {
  readonly origin: string;
  /** Everything the server has printed so far. */
  output(): string;
  /** Ends the server and every process it started. */
  stop(): Promise<void>;
}

/** Starts the project's production server and waits until it answers. */
export async function startProjectServer(project: string): Promise<ProjectServer> {
  const port = await unusedPort();
  const origin = `http://127.0.0.1:${port}`;
  // A process group of its own: npm and the server it starts end together.
  const child = spawn('npm', ['run', '--silent', 'start'], {
    cwd: project,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const ended = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const stop = async (): Promise<void> => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    } catch {
      // The group is already gone.
    }
    await ended;
  };
  for (let attempt = 0; attempt < 600; attempt++) {
    try {
      const probe = await fetch(`${origin}/`);
      await probe.body?.cancel();
      return { origin, output: () => output, stop };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  await stop();
  throw new Error(`The project never served a request:\n${output}`);
}
