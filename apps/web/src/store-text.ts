/** What the store says now, next to the product's saved text, from "Resync from store". */
export type StoreText = { description: string; facts: readonly { kind: string; text: string }[] };
export type TextChanges = { description?: string; added: { kind: string; text: string }[]; gone: string[] };
const factKey = (text: string) => text.toLowerCase().replace(/\s+/g, " ").replace(/[.!\s]+$/, "").trim();
/** Differences between the saved product and the store: a new description, facts only on the store, facts no longer on it. */
export function storeTextChanges(product: Readonly<{ description: string; claims: readonly { text: string }[] }>, store: StoreText): TextChanges | undefined {
  const saved = new Set(product.claims.map((claim) => factKey(claim.text)));
  const onStore = new Set(store.facts.map((fact) => factKey(fact.text)));
  const description = store.description.trim() && store.description.replace(/\s+/g, " ").trim() !== product.description.replace(/\s+/g, " ").trim() ? store.description.trim() : undefined;
  const added = store.facts.filter((fact) => !saved.has(factKey(fact.text)));
  const gone = product.claims.map((claim) => claim.text).filter((text) => !onStore.has(factKey(text)));
  return description || added.length || gone.length ? { ...(description ? { description } : {}), added, gone } : undefined;
}
