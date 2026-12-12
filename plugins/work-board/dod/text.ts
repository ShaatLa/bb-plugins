import { assertNoSecrets } from "../shared/secret-guard";

/** Validate before either persisting or logging a Definition of done item. */
export function normalizeDodText(value: string): string {
  const text = value.trim();
  if (!text || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) throw new Error("Definition of done items must be nonblank single-line text without control characters");
  if (Buffer.byteLength(text, "utf8") > 512) throw new Error("Definition of done items must be at most 512 UTF-8 bytes");
  assertNoSecrets(text, "Definition of done item");
  return text;
}

export function normalizeDodItems(items: string[]): string[] {
  if (!items.length) throw new Error("A card needs at least one Definition of done item");
  if (items.length > 10) throw new Error("A card may have at most 10 Definition of done items; split the card");
  return items.map(normalizeDodText);
}
