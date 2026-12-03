// How the writers compare names (H2-5.3): one normalization, and each looser rule named for what it decides. Identity
// checks (forbidden names, Apply's title collision, key dedupe) compare `comparableFact` values directly.

/** A fact or text compared loosely: lowercase, letters and digits only, single spaces. */
export function comparableFact(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** The same entity's name, compared as `comparableFact`: "Mira" and "mira!" are one name, "" is none. */
export function sameEntityName(a: string, b: string): boolean {
  const left = comparableFact(a);
  return left !== "" && left === comparableFact(b);
}

/**
 * The same name, or one holding the other as whole words ("Kakashi" / "Kakashi Hatake") from four letters on.
 * Loresmith's duplicate rule and Create & fill's "Did you mean" notes; never an identity check ("Hound Dog" is not
 * "Ryo Inui: Hound Dog").
 */
export function nameOverlaps(a: string, b: string): boolean {
  const left = comparableFact(a);
  const right = comparableFact(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  if (shorter.length < 4) return false;
  return longer.startsWith(`${shorter} `) || longer.endsWith(` ${shorter}`) || longer.includes(` ${shorter} `);
}
