import { t, type MessageKey } from '../../i18n';
import { en } from '../../locales/en';

/**
 * Names of component attributes, of their values and of number formats, as
 * the controls show them. A manifest describes attributes for the assistant,
 * in English; these are their names for people, in the interface's language.
 * An attribute a plugin adds that the catalog does not know shows its own
 * name, made readable.
 */

/** Own keys only: a name from a manifest ("constructor") must never reach Object.prototype. */
const known = (key: string): key is MessageKey => Object.hasOwn(en, key);

/** "max-rows" → "Max rows", for names no catalog knows. */
const readable = (name: string) => name.charAt(0).toUpperCase() + name.slice(1).replace(/-/g, ' ');

export function attributeLabel(name: string): string {
  const key = `attr.${name}`;
  return known(key) ? t(key) : readable(name);
}

export function valueLabel(value: string, attribute: string): string {
  // "data" frames the countries with data: that one value reads better as its own words.
  if (attribute === 'focus' && value === 'data') return t('ctrl.focus.data');
  const key = `attr.value.${value}`;
  return known(key) ? t(key) : value;
}

export function formatLabel(format: string): string {
  const key = `fmt.${format}`;
  return known(key) ? t(key) : format;
}
