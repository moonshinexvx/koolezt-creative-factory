import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CreativeFactoryService, htmlToText, StoreProductImporter } from "@koolezt/application";
import { InMemoryCreativeStrategyStore, InMemoryFactoryRepository } from "@koolezt/infrastructure";
import { storeTextChanges } from "../apps/web/src/store-text.js";
import { FakeCompositionProvider, FakeCreativeProvider, FakeVideoGenerationProvider, FakeVoiceProvider } from "@koolezt/providers";
import { FakeExternalMediaDeliveryProvider, InlineCompositionOutputIngestor, LocalReadyPublisher, LocalStorageProvider, MetadataMediaInspector } from "@koolezt/media";

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const shopifyProduct = {
  product: {
    title: "Personalized Dog Address Sign &ndash; Custom Metal Plaque", handle: "dog-address-sign",
    body_html: "<p>Show off your <strong>dog</strong> &amp; your home.</p><ul><li>Laser-cut 16-gauge steel</li><li>Weather-resistant powder coat</li><li>Now only $38.49!</li><li>🌞 Avoid pressure washers</li><li>Laser-cut 16-gauge steel.</li></ul>",
    options: [{ name: "Title", values: ["Default"] }, { name: "Size", values: ["8\"", "12\"", "18\""] }],
    images: [{ src: "https://cdn.shopify.com/s/files/1/0001/front.png?v=1" }, { src: "https://evil.example.com/x.png" }, { src: "//cdn.shopify.com/s/files/1/0001/side.png" }]
  }
};

const store = { current: shopifyProduct as { product: Record<string, unknown> } };
async function setup() {
  store.current = shopifyProduct;
  const root = await mkdtemp(join(tmpdir(), "store-import-"));
  const repository = new InMemoryFactoryRepository();
  const storage = new LocalStorageProvider(join(root, "media"));
  const service = new CreativeFactoryService({ repository, strategyRepository: new InMemoryCreativeStrategyStore(repository), creativeProvider: new FakeCreativeProvider(), videoProvider: new FakeVideoGenerationProvider(), voiceProvider: new FakeVoiceProvider(), compositionProvider: new FakeCompositionProvider(), externalMediaDelivery: new FakeExternalMediaDeliveryProvider(), compositionOutputIngestor: new InlineCompositionOutputIngestor(), storage, mediaInspector: new MetadataMediaInspector(), readyPublisher: new LocalReadyPublisher(join(root, "ready"), storage) });
  const fetchMock = vi.fn(async (url: string | URL | Request) => {
    const href = String(url);
    if (href.endsWith("/products/dog-address-sign.json")) return Object.assign(new Response(JSON.stringify(store.current), { headers: { "content-type": "application/json" } }), {});
    if (href.startsWith("https://cdn.shopify.com/")) return new Response(png, { headers: { "content-type": "image/png" } });
    return new Response("not found", { status: 404 });
  });
  const importer = new StoreProductImporter({ catalog: service, storage, allowedHosts: ["www.koolezt.com", "koolezt.com"], fetch: fetchMock as unknown as typeof fetch });
  return { root, service, storage, importer, fetchMock, dispose: () => rm(root, { recursive: true, force: true }) };
}

describe("product import from the owner's store", () => {
  it("creates a product with description, facts and photos, and adds only new photos on a second import", async () => {
    const s = await setup();
    try {
      const first = await s.importer.import("https://www.koolezt.com/collections/dogs/products/dog-address-sign?variant=1");
      expect(first.created).toBe(true);
      expect(first.product).toMatchObject({ name: "Personalized Dog Address Sign - Custom Metal Plaque", slug: "dog-address-sign", defaultCta: "Shop now" });
      expect(first.product.description).toBe("Show off your dog & your home.\n• Laser-cut 16-gauge steel\n• Weather-resistant powder coat\n• Now only $38.49!\n• 🌞 Avoid pressure washers\n• Laser-cut 16-gauge steel.");
      // Prices never become facts; size options do.
      expect(first.product.claims.map((claim) => claim.text)).toEqual(["Available size: 8\", 12\", 18\"", "Laser-cut 16-gauge steel", "Weather-resistant powder coat", "Avoid pressure washers"]);
      expect(first.product.claims.at(-1)!.kind).toBe("RESTRICTION");
      // Images from other hosts are skipped; Shopify CDN images are fetched at 1600px.
      expect(first.photosAdded).toBe(2);
      expect(first.product.assets.map((asset) => asset.label)).toEqual(["front.png", "side.png"]);
      expect(s.fetchMock.mock.calls.map(([url]) => String(url))).toContain("https://cdn.shopify.com/s/files/1/0001/front.png?v=1&width=1600");
      const second = await s.importer.import("https://koolezt.com/products/dog-address-sign");
      expect(second).toMatchObject({ created: false, photosAdded: 0 });
      expect((await s.service.listProducts())).toHaveLength(1);
    } finally { await s.dispose(); }
  });

  it("refuses links from other sites and links that are not products", async () => {
    const s = await setup();
    try {
      await expect(s.importer.import("https://evil.example.com/products/dog-address-sign")).rejects.toMatchObject({ code: "STORE_IMPORT_URL_INVALID" });
      await expect(s.importer.import("http://www.koolezt.com/products/dog-address-sign")).rejects.toMatchObject({ code: "STORE_IMPORT_URL_INVALID" });
      await expect(s.importer.import("https://www.koolezt.com/collections/dogs")).rejects.toMatchObject({ code: "STORE_IMPORT_URL_INVALID" });
      await expect(s.importer.import("https://www.koolezt.com/products/missing")).rejects.toMatchObject({ code: "STORE_IMPORT_FAILED" });
      expect(s.fetchMock.mock.calls.map(([url]) => String(url))).toEqual(["https://www.koolezt.com/products/missing.json"]);
    } finally { await s.dispose(); }
  });

  it("resyncs the store photos: replaced and new mockups come in, removed ones go, uploads and edits stay", async () => {
    const s = await setup();
    try {
      const { product } = await s.importer.import("https://www.koolezt.com/products/dog-address-sign");
      const [front, side] = product.assets;
      // a photo the owner uploaded (no store address)
      const stored = await s.storage.put("products/manual/my-upload.png", { bytes: png, mimeType: "image/png", extension: "png", metadata: { projectId: product.id, purpose: "PRODUCT_ASSET", originalFilename: "my-upload.png" } });
      const uploaded = { id: stored.id, kind: "IMAGE" as const, label: "my-upload.png", storageKey: stored.storageKey, mimeType: "image/png" };
      await s.service.updateProduct(product.id, { name: "My own name", slug: product.slug, description: "My words", claims: product.claims, defaultCta: "Shop now", assets: [front!, side!, uploaded] });
      // On the store: the front mockup was replaced (same name, new ?v=), side was taken down, two new mockups added.
      store.current = { product: { ...shopifyProduct.product, images: [
        { src: "https://cdn.shopify.com/s/files/1/0001/new-garden.png?v=9" }, { src: "https://cdn.shopify.com/s/files/1/0001/front.png?v=2" }, { src: "https://cdn.shopify.com/s/files/1/0001/night.png?v=3" }
      ] } };
      const result = await s.importer.resync(product.id);
      expect(result).toMatchObject({ photosAdded: 3, photosKept: 0, photosRemoved: 2 });
      expect(result.product.assets.map((asset) => asset.label)).toEqual(["new-garden.png", "front.png", "night.png", "my-upload.png"]);
      expect(result.product.assets[1]!.id).not.toBe(front!.id);
      expect(result.product).toMatchObject({ name: "My own name", description: "My words" });
      // Nothing changed on the store: nothing is downloaded again.
      const downloads = s.fetchMock.mock.calls.length;
      const again = await s.importer.resync(product.id);
      expect(again).toMatchObject({ photosAdded: 0, photosKept: 3, photosRemoved: 0 });
      expect(again.product.assets.map((asset) => asset.id)).toEqual(result.product.assets.map((asset) => asset.id));
      expect(s.fetchMock.mock.calls.length).toBe(downloads + 1);
      // An uploaded main photo stays first.
      await s.service.updateProduct(product.id, { ...again.product, assets: [again.product.assets[3]!, ...again.product.assets.slice(0, 3)] });
      expect((await s.importer.resync(product.id)).product.assets[0]!.label).toBe("my-upload.png");
    } finally { await s.dispose(); }
  });

  it("resync returns the store's current description and facts without saving them, and the page shows only what changed", async () => {
    const s = await setup();
    try {
      const { product } = await s.importer.import("https://www.koolezt.com/products/dog-address-sign");
      expect(product.claims.map((claim) => claim.text)).toContain("Laser-cut 16-gauge steel");
      // the owner adds a fact of their own
      await s.service.updateProduct(product.id, { ...product, claims: [...product.claims, { kind: "FEATURE", text: "Made in our own workshop" }] });
      // On the store: the material line was corrected and the description changed.
      store.current = { product: { ...shopifyProduct.product, body_html: "<p>Show off your dog with a metal sign.</p><ul><li>Laser-cut aluminum</li><li>Weather-resistant powder coat</li><li>🌞 Avoid pressure washers</li></ul>" } };
      const result = await s.importer.resync(product.id);
      expect(result.store.description).toBe("Show off your dog with a metal sign.\n• Laser-cut aluminum\n• Weather-resistant powder coat\n• 🌞 Avoid pressure washers");
      expect(result.store.facts).toEqual([{ kind: "FEATURE", text: 'Available size: 8", 12", 18"' }, { kind: "FEATURE", text: "Laser-cut aluminum" }, { kind: "FEATURE", text: "Weather-resistant powder coat" }, { kind: "RESTRICTION", text: "Avoid pressure washers" }]);
      // nothing saved
      expect((await s.service.getProduct(product.id)).description).toBe(product.description);
      expect((await s.service.getProduct(product.id)).claims.map((claim) => claim.text)).toContain("Laser-cut 16-gauge steel");
      const changes = storeTextChanges(result.product, result.store)!;
      expect(changes.description).toBe(result.store.description);
      expect(changes.added.map((fact) => fact.text)).toEqual(["Laser-cut aluminum"]);
      expect(changes.gone).toEqual(["Laser-cut 16-gauge steel", "Made in our own workshop"]);
      // same text (spacing and a final full stop aside): nothing to show
      expect(storeTextChanges({ description: "A  sign.", claims: [{ text: "Steel." }] }, { description: "A sign.", facts: [{ kind: "FEATURE", text: "steel" }] })).toBeUndefined();
    } finally { await s.dispose(); }
  });

  it("deletes a product by hiding it and freeing its link name, so it can be imported again", async () => {
    const s = await setup();
    try {
      const { product } = await s.importer.import("https://www.koolezt.com/products/dog-address-sign");
      await s.service.hideProduct(product.id);
      expect(await s.service.listProducts()).toHaveLength(0);
      expect((await s.service.listProducts(true))[0]).toMatchObject({ id: product.id, active: false, slug: `dog-address-sign-deleted-${product.id.slice(0, 8)}` });
      const again = await s.importer.import("https://www.koolezt.com/products/dog-address-sign");
      expect(again.created).toBe(true);
      expect(again.product.id).not.toBe(product.id);
      expect(await s.service.listProducts()).toHaveLength(1);
    } finally { await s.dispose(); }
  });

  it("turns description HTML into readable lines", () => {
    expect(htmlToText("<h3>Why you'll love it</h3><p>Made&nbsp;to last<br>outside</p><script>x()</script>")).toBe("Why you'll love it\nMade to last\noutside");
  });
});
