export function passesFilter(item, f = {}) {
  if (f.includePrivate === false && item.private) return false;
  if (f.categories?.length && !f.categories.includes(item.category)) return false;
  if (f.excludeCategories?.includes(item.category)) return false;
  return true;
}

export const slug = (s) => String(s).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'palm';

/** UID for an object we create on the Mac. */
export const newUid = (userName, target, uniqueId, salt = '') =>
  `clie-${slug(userName)}-${target.id}-${uniqueId}${salt ? `-${salt}` : ''}`;

export const readsMac = (t) => t.direction === 'two-way' || t.direction === 'mac-to-palm';
export const writesMac = (t) => t.direction === 'two-way' || t.direction === 'palm-to-mac';
