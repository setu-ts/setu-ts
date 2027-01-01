/**
 * The record pages `setu g module <name> --page` writes beside the list page:
 * `<name>.$id._index.tsx` shows one record with its delete form, and
 * `<name>.$id.edit.tsx` edits it. Both work without JavaScript, share the
 * request-bound service with the list page through `getService`, and answer
 * 404 for an unknown id, also when the record is deleted between loading and
 * sending.
 *
 * @module
 */

import type { DerivedNames } from '../utils/names.ts';
import type { Field } from '../utils/fields.ts';
import { recordNames } from '../utils/singular.ts';
import { templateIdentifiers, type TemplateIdentifiers } from '../utils/template-identifiers.ts';
import {
  fieldDisplay,
  fieldLabel,
  fieldList,
  formInputs,
  LINK_CLASS,
} from './module-page-parts.ts';

/** The response a loader or action throws for an unknown record. */
const NOT_FOUND = `new Response('Not Found', { status: 404, statusText: 'Not Found' })`;

/** The page route `--page` writes for one record. */
export function moduleRecordPagePath(names: DerivedNames): string {
  return `app/routes/_app/${names.kebab}.$id._index.tsx`;
}

/** The page route `--page` writes for editing one record. */
export function moduleEditPagePath(names: DerivedNames): string {
  return `app/routes/_app/${names.kebab}.$id.edit.tsx`;
}

/**
 * The attribute holding one field's value on the edit form: the action's
 * `values` when a refused input came back, the stored record otherwise.
 */
function valueAttribute(field: Field, values: string, record: string): string {
  const stored = `${record}.${field.name}`;
  if (field.type === 'boolean') {
    const checked = field.optional ? `${stored} === true` : stored;
    return `defaultChecked={${values}?.${field.name} ?? ${checked}}`;
  }
  const text = field.optional ? `${stored} ?? ''` : stored;
  return `defaultValue={${values}?.${field.name} ?? ${text}}`;
}

/** The edit action's parse argument: every field, an unticked checkbox as false. */
function patchEntries(fields: readonly Field[], form: string): string {
  const entries = fields.map((field) =>
    field.type === 'boolean'
      ? `${field.name}: ${form}.get('${field.name}') ?? false`
      : `${field.name}: ${form}.get('${field.name}')`,
  );
  return `{ ${entries.join(', ')} }`;
}

/** What the edit action keeps for the form: every field the user typed. */
function valueEntries(fields: readonly Field[], form: string): string {
  const entries = fields.map((field) =>
    field.type === 'boolean'
      ? `${field.name}: ${form}.get('${field.name}') !== null`
      : `${field.name}: String(${form}.get('${field.name}') ?? '')`,
  );
  return `{ ${entries.join(', ')} }`;
}

/**
 * The imports both record pages share: React Router's form pieces, the page
 * helpers, the template's own components, and the module's token — the one
 * value import a page takes from `~kernel/*` (setu.E017).
 */
function pageImports(names: DerivedNames, own: TemplateIdentifiers): string {
  return `import {
  ${own.specifier('Form', 'RouterForm')},
  ${own.specifier('Link', 'RouterLink')},
  redirect,
  useActionData,
  useFormAction,
  useLoaderData,
  useNavigation,
} from 'react-router';
import { getService, ${own.specifier('pageAction', 'runPageAction')} } from '@setu-ts/react-router-plugin';

import { ${own.specifier('Button', 'UiButton')} } from '~/components/ui/button.tsx';
import { ${own.specifier('Card', 'UiCard')}, ${own.specifier('CardContent', 'UiCardContent')} } from '~/components/ui/card.tsx';
import type { ${own.specifier('AppLoadContext', 'RouteLoadContext')} } from '~/lib/load-context.ts';
import { requireUser } from '~/server/require-user.server.ts';
import { getCsrfToken } from '~/server/session.server.ts';
import { ${names.screaming} } from '~kernel/modules/${names.kebab}/${names.kebab}.token.ts';
`;
}

/** The wrapped load signature both record pages share: `params` carries the id. */
function loadSignature(context: string): string {
  return `export async function loader({
  params,
  context,
}: {
  params: { id: string };
  context: ${context};
})`;
}

/**
 * The detail page: every field with its label, a link to the edit page, a link
 * back to the list, and the delete form. Its action only deletes, then
 * redirects (303) to the list.
 *
 * @param names - The module's derived names
 * @param fields - The `--fields` list; absent keeps the default `name` shape
 * @returns The generated `<name>.$id._index.tsx`
 */
export function recordPage(names: DerivedNames, fields?: readonly Field[]): string {
  const p = names.pascal;
  const one = recordNames(names).pascal;
  const own = templateIdentifiers([one, names.camel, names.screaming]);
  const Form = own.local('Form', 'RouterForm');
  const Button = own.local('Button', 'UiButton');
  const Card = own.local('Card', 'UiCard');
  const CardContent = own.local('CardContent', 'UiCardContent');
  const AppLoadContext = own.local('AppLoadContext', 'RouteLoadContext');
  const routerLink = own.local('Link', 'RouterLink');
  const runPageAction = own.local('pageAction', 'runPageAction');
  const record = own.local('record', 'loadedRecord');
  const service = own.local('service', 'moduleService');
  const deleted = own.local('deleted', 'deleteResult');
  const navigation = own.local('navigation', 'routerNavigation');
  const formAction = own.local('formAction', 'pageFormAction');
  const recordId = own.local('id', 'recordId');
  const csrfToken = own.local('csrfToken', 'pageCsrfToken');
  const windowGlobal = own.global('window');
  // The shorthand form is what both formatters collapse `key: key` to.
  const recordBinding = record === 'record' ? 'record' : `record: ${record}`;
  const csrfBinding = csrfToken === 'csrfToken' ? 'csrfToken' : `csrfToken: ${csrfToken}`;
  const rows = fieldList(fields)
    .map((field) =>
      [
        `          <div className='grid gap-1'>`,
        `            <dt className='text-sm font-medium'>${fieldLabel(field.name)}</dt>`,
        `            <dd>${fieldDisplay(field, record)}</dd>`,
        `          </div>`,
      ].join('\n'),
    )
    .join('\n');
  return `${pageImports(names, own)}
export function meta() {
  return [{ title: '${one}' }];
}

/** Only a signed-in user reaches this page. */
export const middleware = [requireUser];

/**
 * Reads one record, or answers 404 for an unknown id. The token is the one
 * value import from \`~kernel/*\`; \`setu check\` refuses any other value import
 * from a page (setu.E017), except from src/shared/ data modules and in React
 * Router .server modules.
 */
${loadSignature(AppLoadContext)} {
  const ${recordId} = params.id;
  const ${record} = await getService(context, ${names.screaming}).get(${recordId});
  if (${record} === undefined) {
    throw ${NOT_FOUND};
  }
  return { ${recordBinding}, ${csrfBinding}: getCsrfToken(context) };
}

/**
 * Deletes through the request-bound service, then returns to the list. An
 * id that is already gone answers 404. For a rate limit, upload check or
 * other guard, use pagePolicies in setu.config.ts with the literal key
 * 'routes/_app/${names.kebab}.$id._index' and on: 'action'.
 */
export async function action({
  params,
  context,
}: {
  params: { id: string };
  context: ${AppLoadContext};
}) {
  const ${recordId} = params.id;
  const ${service} = getService(context, ${names.screaming});
  const ${deleted} = await ${runPageAction}('delete', () => ${service}.delete(${recordId}));
  if (!${deleted}.ok) return ${deleted};
  if (!${deleted}.value) {
    throw ${NOT_FOUND};
  }
  return redirect('/${names.kebab}', 303);
}

export default function ${p}RecordPage() {
  const { ${recordBinding}, ${csrfBinding} } = useLoaderData<typeof loader>();
  const ${deleted} = useActionData<typeof action>();
  const ${navigation} = useNavigation();
  const ${formAction} = useFormAction();
  // Until the page has loaded again too, so a second click cannot send the form twice.
  const submitting = ${navigation}.formAction === ${formAction};

  return (
    <${Card}>
      <${CardContent} className='grid gap-4'>
        <h1 className='text-2xl font-semibold'>${one}</h1>
        <dl className='grid gap-2'>
${rows}
        </dl>
        <div className='flex gap-3'>
          <${routerLink} to={\`/${names.kebab}/\${${record}.id}/edit\`} className='${LINK_CLASS}'>Edit</${routerLink}>
          <${routerLink} to='/${names.kebab}' className='${LINK_CLASS}'>Back to ${p}</${routerLink}>
        </div>
        <${Form}
          method='post'
          onSubmit={(event) => {
            if (!${windowGlobal}.confirm('Delete this record?')) event.preventDefault();
          }}
        >
          <input type='hidden' name='_csrf' value={${csrfToken}} />
          <${Button} type='submit' variant='destructive' disabled={submitting}>{submitting ? 'Deleting…' : 'Delete'}</${Button}>
        </${Form}>
        {${deleted} !== undefined && !${deleted}.ok
          ? <p role='alert' className='text-sm text-destructive'>{${deleted}.error}</p>
          : null}
      </${CardContent}>
    </${Card}>
  );
}
`;
}

/**
 * The edit page: the create form's inputs filled in from the record, Save, and
 * a link back to the record. Its action sends every field to `parsePatch` — an
 * emptied optional field clears, an unticked checkbox saves false — and then
 * redirects (303) to the record. A refused input comes back with what the user
 * typed, so the form keeps it with and without JavaScript.
 *
 * @param names - The module's derived names
 * @param fields - The `--fields` list; absent keeps the default `name` shape
 * @returns The generated `<name>.$id.edit.tsx`
 */
export function editPage(names: DerivedNames, fields?: readonly Field[]): string {
  const p = names.pascal;
  const one = recordNames(names).pascal;
  const own = templateIdentifiers([one, names.camel, names.screaming]);
  const Form = own.local('Form', 'RouterForm');
  const Button = own.local('Button', 'UiButton');
  const Card = own.local('Card', 'UiCard');
  const CardContent = own.local('CardContent', 'UiCardContent');
  const AppLoadContext = own.local('AppLoadContext', 'RouteLoadContext');
  const routerLink = own.local('Link', 'RouterLink');
  const runPageAction = own.local('pageAction', 'runPageAction');
  const record = own.local('record', 'loadedRecord');
  const form = own.local('form', 'actionForm');
  const service = own.local('service', 'moduleService');
  const values = own.local('values', 'typedValues');
  const input = own.local('input', 'patchInput');
  const updated = own.local('updated', 'updateResult');
  const result = own.local('result', 'editResult');
  const navigation = own.local('navigation', 'routerNavigation');
  const formAction = own.local('formAction', 'pageFormAction');
  const recordId = own.local('id', 'recordId');
  const csrfToken = own.local('csrfToken', 'pageCsrfToken');
  const list = fieldList(fields);
  const recordBinding = record === 'record' ? 'record' : `record: ${record}`;
  const csrfBinding = csrfToken === 'csrfToken' ? 'csrfToken' : `csrfToken: ${csrfToken}`;
  // The shorthand form is what both formatters collapse `key: key` to.
  const valuesArg = values === 'values' ? 'values' : `values: ${values}`;
  const editInputs = formInputs(fields, (field) => valueAttribute(field, values, record));
  return `${pageImports(names, own)}
export function meta() {
  return [{ title: 'Edit ${one}' }];
}

/** Only a signed-in user reaches this page. */
export const middleware = [requireUser];

/**
 * Reads the record the form edits, or answers 404 for an unknown id. The
 * token is the one value import from \`~kernel/*\`; \`setu check\` refuses any
 * other value import from a page (setu.E017), except from src/shared/ data
 * modules and in React Router .server modules.
 */
${loadSignature(AppLoadContext)} {
  const ${recordId} = params.id;
  const ${record} = await getService(context, ${names.screaming}).get(${recordId});
  if (${record} === undefined) {
    throw ${NOT_FOUND};
  }
  return { ${recordBinding}, ${csrfBinding}: getCsrfToken(context) };
}

/**
 * Updates through the request-bound service, then returns to the record. An
 * id that is already gone answers 404. A refused input returns what the user
 * typed, so the form keeps it with and without JavaScript. For a rate limit,
 * upload check or other guard, use pagePolicies in setu.config.ts with the
 * literal key 'routes/_app/${names.kebab}.$id.edit' and on: 'action'.
 */
export async function action({
  params,
  request,
  context,
}: {
  params: { id: string };
  request: ${own.global('Request')};
  context: ${AppLoadContext};
}) {
  const ${recordId} = params.id;
  const ${form} = await request.formData();
  const ${service} = getService(context, ${names.screaming});
  const ${values} = ${valueEntries(list, form)};
  const ${input} = ${service}.parsePatch(${patchEntries(list, form)});
  if (typeof ${input} === 'string') return { error: ${input}, ${valuesArg} };
  const ${updated} = await ${runPageAction}('update', () => ${service}.update(${recordId}, ${input}));
  if (!${updated}.ok) return { error: ${updated}.error, ${valuesArg} };
  if (${updated}.value === undefined) {
    throw ${NOT_FOUND};
  }
  return redirect(\`/${names.kebab}/\${${recordId}}\`, 303);
}

export default function ${p}EditPage() {
  const { ${recordBinding}, ${csrfBinding} } = useLoaderData<typeof loader>();
  const ${result} = useActionData<typeof action>();
  const ${values} = ${result}?.values;
  const ${navigation} = useNavigation();
  const ${formAction} = useFormAction();
  // Until the page has loaded again too, so a second click cannot send the form twice.
  const submitting = ${navigation}.formAction === ${formAction};

  return (
    <${Card}>
      <${CardContent} className='grid gap-4'>
        <h1 className='text-2xl font-semibold'>Edit ${one}</h1>
        <${Form} method='post' className='space-y-4'>
          <input type='hidden' name='_csrf' value={${csrfToken}} />
${editInputs}
          <${Button} type='submit' disabled={submitting}>{submitting ? 'Saving…' : 'Save'}</${Button}>
          {${result}?.error
            ? <p role='alert' className='text-sm text-destructive'>{${result}.error}</p>
            : null}
        </${Form}>
        <${routerLink} to={\`/${names.kebab}/\${${record}.id}\`} className='${LINK_CLASS}'>Back to ${one}</${routerLink}>
      </${CardContent}>
    </${Card}>
  );
}
`;
}
