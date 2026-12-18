import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "./api.js";
import { MakeVideos } from "./make-videos.js";
import { storeTextChanges, type TextChanges } from "./store-text.js";

type Draft = { name: string; description: string; facts: string; defaultCta: string; neverChange: string; customersCanChange: string; focus: string };
const emptyDraft: Draft = { name: "", description: "", facts: "", defaultCta: "Shop now", neverChange: "", customersCanChange: "", focus: "" };
const lines = (value: string) => [...new Set(value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
const slugify = (value: string) => value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "product";

function draftFrom(product: any): Draft {
  const rules = product.personalizationVisualAuthority;
  return {
    name: product.name, description: product.description, facts: product.claims.map((claim: any) => claim.text).join("\n"), defaultCta: product.defaultCta,
    neverChange: (rules?.immutableStructure ?? []).join("\n"), customersCanChange: (rules?.authorizedPersonalizationFields ?? []).join("\n"),
    focus: product.creativeNotes ?? ""
  };
}

/** Builds the product API body; existing claim kinds and photos are kept, look rules are saved only when both lists are filled. */
function productBody(draft: Draft, existing?: any, assets?: readonly any[], kinds?: ReadonlyMap<string, string>) {
  const previousKind = new Map<string, string>([...(existing?.claims ?? []).map((claim: any) => [claim.text, claim.kind] as [string, string]), ...(kinds ?? [])]);
  const neverChange = lines(draft.neverChange);
  const customersCanChange = lines(draft.customersCanChange);
  return {
    name: draft.name.trim(), slug: existing?.slug ?? `${slugify(draft.name)}-${Date.now().toString(36)}`, description: draft.description.trim(),
    claims: lines(draft.facts).map((text) => ({ kind: previousKind.get(text) ?? "FEATURE", text })), defaultCta: draft.defaultCta.trim() || "Shop now",
    ...(draft.focus.trim() ? { creativeNotes: draft.focus.trim() } : {}),
    ...(neverChange.length && customersCanChange.length ? { personalizationVisualAuthority: { status: "OPERATOR_CONFIRMED", immutableStructure: neverChange, authorizedPersonalizationFields: customersCanChange, ...(existing?.personalizationVisualAuthority?.authorizedProductConfigurations ? { authorizedProductConfigurations: existing.personalizationVisualAuthority.authorizedProductConfigurations } : {}) } } : {}),
    assets: (assets ?? existing?.assets ?? []).map((asset: any) => ({ id: asset.id, kind: asset.kind, label: asset.label, storageKey: asset.storageKey, mimeType: asset.mimeType }))
  };
}

export function ProductsPage({ sidebar, products, onChanged, isOwner }: Readonly<{ sidebar: ReactNode; products: readonly any[]; onChanged: () => Promise<void>; isOwner: boolean }>) {
  const [selectedId, setSelectedId] = useState<string | undefined>(products[0]?.id);
  const [creating, setCreating] = useState(products.length === 0);
  const [draft, setDraft] = useState<Draft>(() => (products[0] ? draftFrom(products[0]) : emptyDraft));
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [importUrl, setImportUrl] = useState("");
  // The store's newer text after a resync, and which parts the owner ticked to take.
  const [changes, setChanges] = useState<TextChanges | undefined>();
  const [pick, setPick] = useState<{ description: boolean; added: Set<string>; gone: Set<string> }>({ description: false, added: new Set(), gone: new Set() });
  const [storeKinds, setStoreKinds] = useState<Map<string, string>>(new Map());
  const fileInput = useRef<HTMLInputElement>(null);
  const storeArea = useRef<HTMLDivElement>(null);
  // Resync's messages are shown under its button.
  const storeNotice = notice.startsWith("Synced") || notice.startsWith("The store's text");
  // Brings the store's changes into view when a resync finds them.
  useEffect(() => { if (changes) storeArea.current?.scrollIntoView({ behavior: "smooth", block: "center" }); }, [changes]);
  const selected = creating ? undefined : products.find((product) => product.id === selectedId);
  const open = (product: any) => { setFactsChanged(undefined); setCreating(false); setSelectedId(product.id); setDraft(draftFrom(product)); setError(""); setNotice(""); setChanges(undefined); };
  const run = async (action: () => Promise<void>, failure: string) => {
    setWorking(true); setError(""); setNotice("");
    try { await action(); } catch (reason) { setError(reason instanceof Error ? reason.message : failure); } finally { setWorking(false); }
  };
  // Set after a save that changed the description or facts: offers the Marketing Manager's fact check.
  const [factsChanged, setFactsChanged] = useState<string | undefined>();
  const askFactCheck = (productId: string) => run(async () => {
    await api("/api/marketing/fact-checks", "POST", { productId });
    window.dispatchEvent(new CustomEvent("kcf:fact-check", { detail: productId }));
    setFactsChanged(undefined);
    setNotice("The Marketing Manager is checking this product's plans and videos against the new facts. Results and fixes appear in its box above, under \"Check against the product facts\".");
  }, "Could not ask for the fact check.");
  const save = () => run(async () => {
    if (!draft.name.trim() || !draft.description.trim()) throw new Error("Give the product a name and a short description.");
    const textChanged = Boolean(selected) && (draft.description.trim() !== String(selected.description ?? "").trim() || lines(draft.facts).join("\n") !== (selected.claims ?? []).map((claim: any) => claim.text).join("\n"));
    if (selected) await api(`/api/products/${selected.id}`, "PUT", productBody(draft, selected, undefined, storeKinds));
    else { const created = await api("/api/products", "POST", productBody(draft)); setSelectedId(created.id); setCreating(false); }
    await onChanged();
    setNotice("Saved.");
    if (textChanged && selected) setFactsChanged(selected.id);
  }, "Could not save the product.");
  // Reads the product's public data from the store link: name, description, facts and photos.
  const importFromStore = () => run(async () => {
    const result = await api("/api/products/import", "POST", { url: importUrl });
    await onChanged();
    setCreating(false); setSelectedId(result.product.id); setDraft(draftFrom(result.product)); setImportUrl("");
    setNotice(result.created ? `Imported "${result.product.name}" with ${result.photosAdded} photos. Check the facts below, remove any you don't want ads to say, then save.` : `Already here: added ${result.photosAdded} new photo${result.photosAdded === 1 ? "" : "s"}; your edits were kept.`);
  }, "Could not import this product.");
  // Matches the store photos to the store again: new or replaced mockups come in, removed ones go; uploaded photos stay.
  const resync = () => run(async () => {
    if (!selected) return;
    const result = await api(`/api/products/${selected.id}/resync`, "POST", {});
    await onChanged();
    const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const found = result.store ? storeTextChanges(result.product, result.store) : undefined;
    setChanges(found);
    if (found) setPick({ description: Boolean(found.description), added: new Set(found.added.map((fact) => fact.text)), gone: new Set(found.gone) });
    setNotice(`Synced with the store: ${count(result.photosAdded, "new photo")}, ${count(result.photosKept, "photo")} unchanged, ${count(result.photosRemoved, "photo")} no longer on the store removed. ${found ? "The store's text has changed: see below." : "The description and facts match the store."}`);
  }, "Could not sync with the store.");
  // Hides the product everywhere; videos already made keep working.
  const remove = () => run(async () => {
    if (!selected || !window.confirm(`Delete "${selected.name}"? It disappears from Products and the product lists. Videos already made are not affected, and you can import it again from the store later.`)) return;
    await api(`/api/products/${selected.id}`, "DELETE");
    const next = products.find((product) => product.id !== selected.id);
    await onChanged();
    if (next) open(next); else { setSelectedId(undefined); setCreating(true); setDraft(emptyDraft); }
    setNotice(`Deleted "${selected.name}".`);
  }, "Could not delete the product.");
  const uploadPhotos = (files: FileList | null) => run(async () => {
    if (!selected || !files?.length) return;
    for (const file of Array.from(files)) {
      const form = new FormData();
      form.append("file", file);
      const response = await fetch(`/api/products/${selected.id}/assets`, { method: "POST", headers: { "x-koolezt-actor": "web-user" }, body: form });
      const json = await response.json();
      if (!response.ok) throw new Error(json.message ?? `Could not upload ${file.name}.`);
    }
    if (fileInput.current) fileInput.current.value = "";
    await onChanged();
  }, "Could not upload the photos.");
  const updateAssets = (assets: readonly any[]) => run(async () => { await api(`/api/products/${selected.id}`, "PUT", productBody(draftFrom(selected), selected, assets)); await onChanged(); }, "Could not update the photos.");
  const field = (key: keyof Draft, label: string, rows = 0, hint = "") => <label>{label}{hint && <small className="muted">{hint}</small>}{rows ? <textarea rows={Math.min(24, Math.max(rows, draft[key].split("\n").length + 1, Math.ceil(draft[key].length / 90) + 1))} value={draft[key]} onChange={(event) => setDraft({ ...draft, [key]: event.target.value })} /> : <input value={draft[key]} onChange={(event) => setDraft({ ...draft, [key]: event.target.value })} />}</label>;
  const photos = (selected?.assets ?? []).filter((asset: any) => asset.kind === "IMAGE");
  // Puts the ticked store text into the form; nothing is saved until "Save changes".
  const takeStoreText = () => {
    if (!changes) return;
    const facts = lines(draft.facts).filter((text) => !pick.gone.has(text));
    const added = changes.added.filter((fact) => pick.added.has(fact.text));
    setDraft({ ...draft, ...(pick.description && changes.description ? { description: changes.description } : {}), facts: [...facts, ...added.map((fact) => fact.text)].join("\n") });
    setStoreKinds(new Map([...storeKinds, ...added.map((fact) => [fact.text, fact.kind] as [string, string])]));
    setChanges(undefined);
    setNotice("The store's text is in the form below. Check it, then click Save changes. Scripts written before keep the old text: start a new creative brief after saving.");
  };
  const toggle = (key: "added" | "gone", text: string) => setPick((current) => { const next = new Set(current[key]); if (next.has(text)) next.delete(text); else next.add(text); return { ...current, [key]: next }; });
  const storeBox = changes && selected && <section className="card store-changes"><h3>The store's text has changed</h3>
    <p className="muted">Tick what to take from the store. It goes into the form below; nothing is saved until you click <b>Save changes</b>.</p>
    {changes.description && <label className="store-change"><input type="checkbox" checked={pick.description} onChange={(event) => setPick({ ...pick, description: event.target.checked })} /> <span><b>Use the store's description</b>
      <span className="store-text-pair"><span><small className="muted">Now</small><span className="store-old">{selected.description}</span></span><span><small className="muted">On the store</small><span className="store-new">{changes.description}</span></span></span></span></label>}
    {changes.added.length > 0 && <><h4>New facts on the store: add</h4>{changes.added.map((fact) => <label key={fact.text} className="store-change"><input type="checkbox" checked={pick.added.has(fact.text)} onChange={() => toggle("added", fact.text)} /> <span className="store-new">{fact.text}</span></label>)}</>}
    {changes.gone.length > 0 && <><h4>Facts no longer on the store: remove</h4><p className="muted small">Untick a fact you added yourself and want to keep.</p>{changes.gone.map((text) => <label key={text} className="store-change"><input type="checkbox" checked={pick.gone.has(text)} onChange={() => toggle("gone", text)} /> <span className="store-old">{text}</span></label>)}</>}
    <div className="winner-actions"><button className="primary" onClick={takeStoreText}>Put the ticked text in the form</button><button onClick={() => setChanges(undefined)}>Keep my text</button></div>
  </section>;

  const list = <aside className="project-browser winner-library">
    <div className="project-browser-header"><h2>Products</h2><button className="primary" onClick={() => { setCreating(true); setDraft(emptyDraft); setError(""); setNotice(""); }}>+ Add product</button></div>
    <div className="store-import">
      <input type="url" placeholder="Paste a koolezt.com product link" value={importUrl} onChange={(event) => setImportUrl(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && importUrl.trim()) void importFromStore(); }} />
      <button disabled={working || !importUrl.trim()} onClick={() => void importFromStore()}>{working && importUrl ? "Importing…" : "Import from store"}</button>
    </div>
    <div className="winner-list">{products.map((product) => <button key={product.id} className={`winner-card ${!creating && selected?.id === product.id ? "active" : ""}`} onClick={() => open(product)}><b>{product.name}</b><span>{product.assets.filter((asset: any) => asset.kind === "IMAGE").length} photos · {product.claims.length} facts</span></button>)}
      {products.length === 0 && <p className="empty">No products yet.</p>}</div>
  </aside>;

  return <main className="app-shell">{sidebar}{list}<section className="workspace workspace-static winner-workspace"><div className="workspace-panel">
    {error && <p className="error" role="alert">{error}</p>}
    {notice && !storeNotice && <p className="notice" role="status">{notice}</p>}
    {/* Making videos is the main job here, so it comes first; the product details and photos follow. */}
    {selected && <MakeVideos key={`${selected.id}:${photos.length}`} productId={selected.id} reportReady={photos.length > 0} />}
    <section className="card product-form"><h2>{selected ? selected.name : "Add a product"}</h2>
      <p className="muted">The AI only uses what you write here: facts are the only claims new videos may make, and the photos are the only images they show.</p>
      {field("name", "Product name")}
      {field("description", "Description", 4)}
      {field("facts", "Facts the ads may say (one per line)", 6, "Only real, checkable facts. Process notes (like shipping steps) don't belong here.")}
      {field("focus", "Focus for new ads (optional)", 2, "What every new brief and script must sell, e.g. The LED backlight glowing at night and the white back plate")}
      {field("defaultCta", "Default call to action")}
      <h4>Product look rules (optional)</h4>
      <div className="form-grid two">{field("neverChange", "Never change (one per line)", 4, "e.g. Vertical sign shape, house number in the middle")}{field("customersCanChange", "Customers can change (one per line)", 4, "e.g. Pet design, house number, street name")}</div>
      <div className="winner-actions"><button className="primary" disabled={working} onClick={() => void save()}>{working ? "Saving…" : selected ? "Save changes" : "Create product"}</button>
        {selected && <button disabled={working} onClick={() => void resync()} title="Get the current photos from the store again, and compare the description and facts with the store">Resync from store</button>}
        {selected && isOwner && <button className="danger" disabled={working} onClick={() => void remove()}>Delete product</button>}</div>
      {factsChanged && selected?.id === factsChanged && <div className="store-changes card">
        <b>The description or facts changed.</b> <span className="muted small">Plans and videos written before still use the old text and pictures.</span>
        <div className="winner-actions"><button className="primary" disabled={working} onClick={() => void askFactCheck(factsChanged)}>Ask the Marketing Manager to check them (about $0.15, plus about $0.15 for each fix)</button>
          <button disabled={working} onClick={() => setFactsChanged(undefined)}>Not now</button></div>
      </div>}
      {/* Resync's result sits right under its button (it used to appear far above, out of sight). */}
      <div ref={storeArea}>{notice && storeNotice && <p className="notice" role="status">{notice}</p>}{storeBox}</div>
    </section>
    {selected && <section className="card"><h3>Product photos</h3>
      <p className="muted">New videos are built only from these photos. The first one is the main photo. Use clear, high-resolution images of the real product. Changed the mockups on the store? Click <b>Resync from store</b> above.</p>
      <div className="photo-grid">{photos.map((photo: any, index: number) => <figure key={photo.id} className={index === 0 ? "main-photo" : ""}>
        <img src={`/api/assets/${photo.id}`} alt={photo.label} />
        <figcaption>{index === 0 ? <b>Main photo</b> : <button disabled={working} onClick={() => void updateAssets([photo, ...selected.assets.filter((asset: any) => asset.id !== photo.id)])}>Make main</button>}
          <button className="danger" disabled={working} onClick={() => { if (window.confirm("Remove this photo from the product? Videos already made are not affected.")) void updateAssets(selected.assets.filter((asset: any) => asset.id !== photo.id)); }}>Remove</button></figcaption>
      </figure>)}</div>
      {photos.length === 0 && <p className="empty">No photos yet. Add at least one to make videos.</p>}
      <label className="upload-label">Add photos (PNG, JPEG or WebP)<input ref={fileInput} type="file" multiple accept="image/png,image/jpeg,image/webp" disabled={working} onChange={(event) => void uploadPhotos(event.target.files)} /></label>
    </section>}
  </div><aside id="plan-panel" className="plan-panel" aria-label="Open video plan" /></section></main>;
}
