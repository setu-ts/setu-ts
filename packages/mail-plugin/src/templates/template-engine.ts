/**
 * TemplateEngine — renders named mail body templates. Two arms share one
 * registry and one lookup: `{{ variable }}` strings (HTML bodies escape
 * interpolated values; text bodies substitute raw) and view components
 * rendered through the `IViewEngine` registered under `CAPABILITIES.VIEW`
 * (M102). A template's `subject`, when present, is interpolated like a text
 * body (never HTML-escaped) and used by `sendTemplate` when the message
 * gives no subject of its own.
 *
 * `render` is asynchronous because `IViewEngine.render` answers
 * `string | Promise<string>` and an async component's render genuinely is a
 * promise; the string arm shares the signature so a caller has one shape to
 * await. Being `async`, every refusal is a rejection, never a synchronous
 * throw from a method typed `Promise` (the M52b class).
 *
 * @module
 */
import type { IViewEngine } from '@setu-ts/common';
import type {
  MailComponentTemplate,
  MailStringTemplate,
  MailTemplate,
} from '../interfaces/index.ts';
import { readTemplates } from '../option-checks.ts';

/** Matches a `{{ key }}` placeholder with any surrounding inner whitespace. */
const PLACEHOLDER = /\{\{\s*([\w.$-]+)\s*\}\}/g;

/** A rendered template body. Only present bodies are returned. */
export interface RenderedTemplate {
  html?: string;
  text?: string;
  /** The template's interpolated `subject`, when the template carries one. */
  subject?: string;
}

/**
 * Escapes the five HTML-significant characters so interpolated user data cannot
 * inject markup into an HTML body.
 *
 * @param value - The raw value
 * @returns The HTML-escaped value
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Whether `value` has a member of its own or its class, not one every object inherits. */
function hasMember(value: object, key: string): boolean {
  return Object.hasOwn(value, key) || (key in value && !(key in Object.prototype));
}

/**
 * Discriminates the component arm of {@linkcode MailTemplate}. The one
 * definition both `MailPlugin` (deciding whether to resolve an engine) and
 * this class (deciding how to render) read, so the two cannot disagree about
 * which templates need one. Internal: not exported from the package barrel.
 *
 * @param template - The template to classify
 * @returns `true` for a component template
 */
export function isComponentTemplate(template: MailTemplate): template is MailComponentTemplate {
  return 'view' in template && template.view !== undefined;
}

/**
 * Renders a template's bodies and leaves its `subject` out: what
 * `MailService.sendTemplate` uses when the message has a subject of its own.
 * Set by the class, which alone reads the templates; not exported by the package.
 */
export let renderBodies: (
  engine: TemplateEngine,
  name: string,
  data: Readonly<Record<string, unknown>>,
) => Promise<RenderedTemplate>;

/**
 * A registry of named body templates: `{{ variable }}` strings and view
 * components, rendered through one `render`.
 *
 * @since 0.1.0
 */
export class TemplateEngine {
  readonly #templates: ReadonlyMap<string, MailTemplate>;
  readonly #viewEngine: IViewEngine | undefined;

  /**
   * @param templates - Named templates (from `MailPluginOptions.templates`)
   * @param viewEngine - The engine the component arm renders through; required
   *   when any template is a component template, and resolved by `MailPlugin`
   *   from `CAPABILITIES.VIEW` at `register()`
   * @throws {TypeError} If a template is malformed
   * @throws {Error} If a component template is configured and `viewEngine` is
   *   absent — refused here, at construction, so the failure is a startup
   *   failure naming the template and both remedies rather than a throw on the
   *   first `sendTemplate` (the M92 `@Render` precedent)
   */
  constructor(templates?: Readonly<Record<string, MailTemplate>>, viewEngine?: IViewEngine) {
    this.#templates = new Map(
      Object.entries(readTemplates(templates as Readonly<Record<string, unknown>> | undefined)),
    );
    this.#viewEngine = viewEngine;
    if (viewEngine === undefined) {
      for (const [name, template] of this.#templates) {
        if (isComponentTemplate(template)) {
          throw new Error(
            `Mail template "${name}" is a view component, but no CAPABILITIES.VIEW provider is ` +
              'registered. Register ViewPlugin from @setu-ts/view-plugin (or any other provider ' +
              'of CAPABILITIES.VIEW) so the body can be rendered, or remove the component ' +
              'templates.',
          );
        }
      }
    }
  }

  /** Reports whether a template is registered. */
  has(name: string): boolean {
    return this.#templates.has(name);
  }

  /**
   * Renders a template's bodies with `data`.
   *
   * A string template substitutes `{{ key }}` placeholders and refuses a key
   * absent from `data`, or whose value is `undefined`, `null` or a function. A dotted
   * key (`{{ user.name }}`) reads the literal key `user.name` when `data`
   * has it, and otherwise walks the path (`data.user.name`); a missing or
   * `null` step is the same refusal, naming the whole key. Getters of a
   * class instance are read; what every object inherits (`constructor`,
   * `__proto__`, `toString`, …) is not. A template's `subject` is interpolated the same way, but
   * never HTML-escaped. A component template passes `data` to each component
   * VERBATIM as its props and performs no missing-key check on the bodies — a
   * component reads whatever it reads, so an absent key renders as
   * `undefined`; the compile-time route is `engine.render(Component, props)`
   * by hand.
   *
   * @param name - Template name
   * @param data - Interpolation variables, or the component's props
   * @returns The rendered `html`/`text` bodies (and `subject`) that the
   *   template defines
   * @throws {Error} If the template is unknown, or (string arm) a placeholder
   *   key is absent from `data` or its value is `undefined`, `null` or a function; a
   *   component that throws rejects with the engine's own error unwrapped
   */
  async render(name: string, data: Readonly<Record<string, unknown>>): Promise<RenderedTemplate> {
    return await this.#render(name, data, true);
  }

  static {
    // A subclass with a `render` of its own keeps rendering through it.
    renderBodies = (engine, name, data) =>
      engine.render === TemplateEngine.prototype.render
        ? engine.#render(name, data, false)
        : engine.render(name, data);
  }

  async #render(
    name: string,
    data: Readonly<Record<string, unknown>>,
    withSubject: boolean,
  ): Promise<RenderedTemplate> {
    const template = this.#templates.get(name);
    if (template === undefined) {
      throw new Error(`Unknown mail template: ${name}`);
    }
    const result = isComponentTemplate(template)
      ? await this.#renderComponent(template, data)
      : this.#renderString(template, data, name);
    // A subject is a plain-text string template in both arms: it is
    // interpolated like a text body, so a missing key refuses the send.
    if (withSubject && template.subject !== undefined) {
      result.subject = this.#interpolate(template.subject, data, name, false);
    }
    return result;
  }

  /** The string arm: `{{ key }}` substitution, escaping the html body. */
  #renderString(
    template: MailStringTemplate,
    data: Readonly<Record<string, unknown>>,
    name: string,
  ): RenderedTemplate {
    const result: RenderedTemplate = {};
    if (template.html !== undefined) {
      result.html = this.#interpolate(template.html, data, name, true);
    }
    if (template.text !== undefined) {
      result.text = this.#interpolate(template.text, data, name, false);
    }
    return result;
  }

  /**
   * The component arm: each body through the ONE view engine. Both `await`s
   * are load-bearing — the engine's return is `string | Promise<string>`, and
   * skipping one would write the literal text `[object Promise]` into a mail
   * body for exactly the async components the port's promise arm exists for.
   */
  async #renderComponent(
    template: MailComponentTemplate,
    data: Readonly<Record<string, unknown>>,
  ): Promise<RenderedTemplate> {
    // `#viewEngine` is present whenever a component template exists: the
    // constructor refused the other combination, and the template map is a
    // private copy taken at construction, so no later edit to the caller's
    // object can add a component template the check never saw.
    const engine = this.#viewEngine as IViewEngine;
    // `data` is typed `Record<string, unknown>` by the committed
    // `IMailer.sendTemplate` contract, and `Component<never>` is the one type
    // every component is assignable to; the cast is the only way to hand the
    // untyped bag to the component, and it is confined to these two lines.
    const result: RenderedTemplate = { html: await engine.render(template.view, data as never) };
    if (template.text !== undefined) {
      result.text = await engine.render(template.text, data as never);
    }
    return result;
  }

  /**
   * Resolves a placeholder key: the literal key when `data` has it, otherwise
   * the dotted path. A missing or `null` step refuses, naming the whole key.
   */
  #resolveVariable(key: string, data: Readonly<Record<string, unknown>>, name: string): unknown {
    const refuse = (): never => {
      throw new Error(`Unknown template variable "${key}" in template "${name}"`);
    };
    // A method, such as an array's own `map`, is not a value to print.
    const printable = (value: unknown): unknown =>
      value === undefined || value === null || typeof value === 'function' ? refuse() : value;
    if (hasMember(data, key)) {
      return printable(data[key]);
    }
    let current: unknown = data;
    for (const segment of key.split('.')) {
      if (typeof current !== 'object' || current === null || !hasMember(current, segment)) {
        return refuse();
      }
      current = (current as Record<string, unknown>)[segment];
    }
    return printable(current);
  }

  /** Replaces every `{{ key }}` with its resolved value, escaping for HTML when asked. */
  #interpolate(
    body: string,
    data: Readonly<Record<string, unknown>>,
    name: string,
    escape: boolean,
  ): string {
    return body.replace(PLACEHOLDER, (_match, key: string): string => {
      const value = this.#resolveVariable(key, data, name);
      return escape ? escapeHtml(String(value)) : String(value);
    });
  }
}
