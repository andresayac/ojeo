import type { Db } from '../db.js';
import { UserError } from '../errors.js';

/**
 * Deliveries to people outside the team. An organization admin lists the
 * email domains its data may go to by email; with none (the default),
 * deliveries go to members only. A domain covers its own addresses, not its
 * subdomains': each is listed on its own.
 */

/** An email address as people type it: something, an @, a domain with a dot. No names, no lists. */
const EMAIL = /^[^\s@<>()[\],;:"']+@[^\s@<>()[\],;:"']+\.[^\s@<>()[\],;:"']+$/;
/** A domain name in ASCII (internationalized ones in their xn-- form). */
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

export const MAX_DOMAINS = 50;

export const isEmail = (s: string) => s.length <= 254 && EMAIL.test(s);
export const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

/** The domains a team's organization lets deliveries go to outside the team. */
export async function deliveryDomains(db: Db, teamId: string): Promise<string[]> {
  const rows = await db.query<{ delivery_domains: string[] }>(
    'SELECT o.delivery_domains FROM teams t JOIN organizations o ON o.id = t.organization_id WHERE t.id = $1',
    [teamId],
  );
  return rows[0]?.delivery_domains ?? [];
}

/** The list an admin saves: domains, each once, in lower case; "@example.com" counts as example.com. */
export function parseDomains(input: unknown): string[] {
  const list = typeof input === 'string' ? input.split(/[\s,;]+/) : input;
  if (!Array.isArray(list) || !list.every((d) => typeof d === 'string')) {
    throw new UserError('domains must be a list of email domains, such as example.com.', 'invalid', 'org.bad_domains');
  }
  const domains = [...new Set((list as string[]).map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
  const wrong = domains.filter((d) => !DOMAIN.test(d));
  if (wrong.length) throw new UserError(`These are not email domains: ${wrong.join(', ')}. Write them as example.com.`, 'invalid', 'org.bad_domain', { p1: wrong.join(', ') });
  if (domains.length > MAX_DOMAINS) throw new UserError(`At most ${MAX_DOMAINS} domains.`, 'invalid', 'org.too_many_domains', { p1: MAX_DOMAINS });
  return domains.sort();
}
