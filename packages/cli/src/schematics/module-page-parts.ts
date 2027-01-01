/**
 * The parts every generated module page shares: the styled form inputs, the
 * field labels, and the text one stored field value renders as.
 *
 * `module-full-stack.ts` (the list page) and `module-record-pages.ts` (the
 * detail and edit pages) both render from here, so neither imports the other.
 * `setu generate` runs the project's formatter on these files, so a line may be long here.
 *
 * @module
 */

import { MODULE_TEXT_MAX_LENGTH } from '../constants.ts';
import type { Field } from '../utils/fields.ts';

/** The input classes the template's own forms use. */
const INPUT_CLASS = 'h-9 w-full rounded-md border border-input bg-transparent px-3 shadow-xs';
const LABEL_CLASS = 'grid gap-2 text-sm font-medium';
const CHECKBOX_LABEL_CLASS = 'flex items-center gap-2 text-sm font-medium';
/** The link classes the template's own pages use. */
export const LINK_CLASS = 'font-medium underline underline-offset-4';

/** The fields a page renders: the `--fields` list, or the default `name` field. */
export function fieldList(fields?: readonly Field[]): readonly Field[] {
  return fields ?? [{ name: 'name', type: 'string', optional: false }];
}

/** The capitalized text a field's form label, column header and detail row show. */
export function fieldLabel(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * The text one stored field value renders as: Yes or No for a boolean, an
 * empty cell for an optional field without a value.
 *
 * @param field - The field the value belongs to
 * @param record - The local the stored record is read from
 * @returns The JSX expression for the value
 */
export function fieldDisplay(field: Field, record = 'item'): string {
  const value = `${record}.${field.name}`;
  if (field.type === 'boolean') {
    return field.optional
      ? `{${value} === true ? 'Yes' : ${value} === false ? 'No' : ''}`
      : `{${value} ? 'Yes' : 'No'}`;
  }
  return field.optional ? `{${value} ?? ''}` : `{${value}}`;
}

/**
 * A text input as both formatters lay it out: the class alone makes it too long for one line.
 * It takes no text while a create is being sent, because a successful one clears the form.
 */
function styledInput(...attributes: readonly string[]): string {
  const lines = [...attributes, 'readOnly={submitting}', `className='${INPUT_CLASS}'`];
  return `<input\n${lines.map((line) => `              ${line}\n`).join('')}            />`;
}

/** A checkbox input. */
function checkboxInput(name: string, extra?: string): string {
  return `<input type='checkbox' name='${name}'${extra === undefined ? '' : ` ${extra}`} disabled={submitting} />`;
}

/** One labelled control, indented as the form renders it. */
function labelled(labelClass: string, label: string, control: string): string {
  return `          <label className='${labelClass}'>\n            ${label}\n            ${control}\n          </label>`;
}

/**
 * The form's inputs: one labelled input per field, the default name otherwise.
 *
 * The create form calls it bare; the edit page passes `valueAttribute` to give
 * every control the record's value, so a refused input keeps what the user
 * typed even on a full document reload.
 *
 * @param fields - The `--fields` list; absent keeps the default `name` shape
 * @param valueAttribute - The per-field attribute holding the record's value
 * @returns The form's label and input elements
 */
export function formInputs(
  fields?: readonly Field[],
  valueAttribute?: (field: Field) => string,
): string {
  if (fields === undefined) {
    const extra = valueAttribute?.({ name: 'name', type: 'string', optional: false });
    return labelled(
      LABEL_CLASS,
      'Name',
      styledInput(
        "name='name'",
        ...(extra === undefined ? [] : [extra]),
        `maxLength={${MODULE_TEXT_MAX_LENGTH}}`,
      ),
    );
  }
  return fields
    .map((field) => {
      const extra = valueAttribute?.(field);
      const label = fieldLabel(field.name);
      if (field.type === 'boolean') {
        return labelled(CHECKBOX_LABEL_CLASS, label, checkboxInput(field.name, extra));
      }
      const required = field.optional ? [] : ['required'];
      const input =
        field.type === 'string'
          ? styledInput(
              `name='${field.name}'`,
              ...(extra === undefined ? [] : [extra]),
              ...required,
              `maxLength={${MODULE_TEXT_MAX_LENGTH}}`,
            )
          : styledInput(
              "type='number'",
              `name='${field.name}'`,
              ...(extra === undefined ? [] : [extra]),
              ...required,
              "step='any'",
            );
      return labelled(LABEL_CLASS, label, input);
    })
    .join('\n');
}
