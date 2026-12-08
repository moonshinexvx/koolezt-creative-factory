/* eslint-disable @typescript-eslint/no-explicit-any */
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AdResearchService, adStrength, landingImage, landingUrl, parseResearchTab, researchDate } from "@koolezt/application";
import { InMemoryAdResearchStore } from "@koolezt/infrastructure";
import { ClaudeAdResearchAnalyst, fitResearchNotes, GoogleSheetsReader, shortenNote } from "@koolezt/providers";
import type { AdResearchAnalysis, Product } from "@koolezt/domain";

const header = ["No.", "Niche", "Advertiser", "Product", "Running since", "Months running", "Video length", "Hook (first 3 sec)", "Headline", "Main text", "Ad copies", "Landing page", "Platforms", "Ad link"];
const tab = {
  title: "Week 07-12",
  rows: [
    ["Date", "06-12-2026"], [],
    header,
    ["1", "Address sign", "Insgifts", "Reflective house numbers", "Sep 19, 2024", "~27 months", "Video", "Reflective numbers at night", "Reflective House Numbers", "Make your house easy to find.", "1", "", "Facebook, Instagram", "https://www.facebook.com/ads/library/?id=904475254829829"],
    ["2", "Pet memorial", "Suzitee", "Pet memorial stone", "Mar 17, 2025", "~21 months", "Image", "Stone with dog portrait", "Pet Memorial Stone (Shop Now)", "A piece of my heart is in heaven.", "Multiple versions", "SUZITEE.COM", "Facebook", "https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&id=1394515041719701"],
    ["3", "Pet", "Nobody", "No link", "Jan 1, 2026", "", "", "", "", "", "", "", "", "not a link"]
  ]
};
const analysis = (productId: string): AdResearchAnalysis => ({
  whyItWorks: ["Shows the product at night", "Solves a clear problem"], hook: "Glowing numbers in the dark", angle: "Easy to find", emotion: "Relief", audience: "Home owners",
  productId, productIdea: "Show our LED sign glowing at dusk as a driver finds the house.", hookLines: ["Can drivers find your house?", "Light up your address", "Never missed again"],
  primaryText: "Make your home easy to find, day and night.", headline: "Your address, glowing", watchOut: "Do not copy their brand."
});
const product = (id: string, name: string, active = true): Product => ({ id, name, slug: name.toLowerCase(), active, description: `${name} facts`, claims: [], defaultCta: "Shop now", assets: [], createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" });

describe("Ad Research sheet", () => {
  it("reads Muse's weekly tab by header names and skips rows without an Ad Library ID", () => {
    const rows = parseResearchTab(tab);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ libraryId: "904475254829829", week: "Week 07-12", checkedOn: "2026-12-06", niche: "Address sign", runningSince: "2024-09-19", monthsRunning: 27, adCopies: 1, adLink: "https://www.facebook.com/ads/library/?id=904475254829829" });
    expect(rows[1]).toMatchObject({ libraryId: "1394515041719701", adCopies: 2, landingPage: "SUZITEE.COM", videoLength: "Image" });
    // Columns are found by name, so a reordered or missing column still works.
    const moved = parseResearchTab({ title: "Week 14-12", rows: [["Ad link", "Advertiser", "Running since"], ["https://www.facebook.com/ads/library/?id=1234567", "Callie", "19/09/2024"]] });
    expect(moved).toEqual([expect.objectContaining({ libraryId: "1234567", advertiser: "Callie", runningSince: "2024-09-19", niche: "" })]);
    expect(researchDate("Feb 30, 2026")).toBeUndefined();
    expect(parseResearchTab({ title: "Notes", rows: [["Anything"]] })).toEqual([]);
  });

  it("scores winners by months running, extra copies and video", () => {
    expect(adStrength({ runningSince: "2024-09-19", checkedOn: "2026-12-06", videoLength: "Video", adCopies: 1 })).toEqual({ score: 80, label: "Proven winner", monthsRunning: 26.5 });
    expect(adStrength({ monthsRunning: 3, videoLength: "Image", adCopies: 6 })).toMatchObject({ score: 38, label: "Promising" });
    expect(adStrength({ videoLength: "" })).toEqual({ score: 0, label: "New test" });
  });
});

describe("Ad Research landing picture", () => {
  it("turns sheet text into public https URLs only", () => {
    expect(landingUrl("WUFFES.COM/SAVE50%")?.toString()).toBe("https://wuffes.com/SAVE50%");
    expect(landingUrl("http://shop.example/p")?.protocol).toBe("https:");
    for (const bad of ["", "localhost", "http://127.0.0.1/a", "https://[::1]/", "https://user:pw@shop.example", "https://shop.example:8080/", "https://db.internal/x"]) expect(landingUrl(bad)).toBeUndefined();
  });

  it("reads og:image, follows safe redirects and never fetches private addresses", async () => {
    const calls: string[] = [];
    const http = (async (input: URL | string) => {
      calls.push(String(input));
      if (String(input) === "https://shop.example/") return new Response("", { status: 301, headers: { location: "/p/sign" } });
      return new Response(`<html><head><meta property="og:image" content="/img/sign.jpg?a=1&amp;b=2"></head></html>`, { headers: { "content-type": "text/html" } });
    }) as typeof fetch;
    expect(await landingImage("shop.example", http, async () => ["93.184.216.34"])).toBe("https://shop.example/img/sign.jpg?a=1&b=2");
    expect(calls).toEqual(["https://shop.example/", "https://shop.example/p/sign"]);
    calls.length = 0;
    expect(await landingImage("evil.example", http, async () => ["10.0.0.5"])).toBeUndefined();
    expect(await landingImage("evil.example", http, async () => ["::ffff:127.0.0.1"])).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("Ad Research service", () => {
  it("adds new ads once, finds pictures, and writes Claude's notes one ad at a time without repeating a failure", async () => {
    const store = new InMemoryAdResearchStore();
    const seen: { advertiser: string; products: string[] }[] = [];
    let fail = true;
    const service = new AdResearchService({
      store, products: async () => [product("p1", "LED Sign"), product("p2", "Old sign", false)],
      sheets: { email: "reader@example.iam.gserviceaccount.com", readTabs: async () => [tab] },
      analyst: { analyze: async (ad, products) => { seen.push({ advertiser: ad.advertiser, products: products.map((item) => item.id) }); if (fail) { fail = false; throw new Error("Claude is busy"); } return analysis("p1"); } },
      findImage: async (landing) => (landing === "SUZITEE.COM" ? "https://suzitee.com/og.jpg" : undefined),
      now: () => new Date("2026-12-07T05:00:00.000Z")
    });
    expect(service.status()).toEqual({ sheet: true, claude: true, sheetEmail: "reader@example.iam.gserviceaccount.com" });
    expect(await service.sync()).toEqual({ tabs: 1, ads: 2, added: 2, updated: 0 });
    expect(await service.sync()).toEqual({ tabs: 1, ads: 2, added: 0, updated: 0 });
    expect(await service.findImages()).toBe(2);
    expect(await service.findImages()).toBe(0);

    expect(await service.analyzeNext()).toBe(true);
    expect(await service.analyzeNext()).toBe(true);
    expect(await service.analyzeNext()).toBe(false);
    expect(seen).toEqual([{ advertiser: "Insgifts", products: ["p1"] }, { advertiser: "Suzitee", products: ["p1"] }]);
    const ads = await service.list();
    const insgifts = ads.find((ad) => ad.advertiser === "Insgifts")!;
    const suzitee = ads.find((ad) => ad.advertiser === "Suzitee")!;
    expect(insgifts).toMatchObject({ analysisStatus: "FAILED", analysisError: "Claude is busy", strength: { label: "Proven winner" } });
    expect(suzitee).toMatchObject({ analysisStatus: "DONE", imageUrl: "https://suzitee.com/og.jpg", analysis: { productId: "p1" } });

    // Only a click repeats a failed note.
    expect((await service.analyzeAgain(insgifts.id)).analysisStatus).toBe("PENDING");
    expect(await service.analyzeNext()).toBe(true);
    expect((await store.get(insgifts.id)).analysisStatus).toBe("DONE");

    // A changed row updates the card but keeps its notes.
    const edited = { ...tab, rows: tab.rows.map((row) => (row[0] === "2" ? row.map((cell, index) => (index === 8 ? "New headline" : cell)) : row)) };
    const again = new AdResearchService({ store, products: async () => [], sheets: { email: "x", readTabs: async () => [edited] } });
    expect(await again.sync()).toMatchObject({ added: 0, updated: 1 });
    expect(await store.get(suzitee.id)).toMatchObject({ headline: "New headline", analysisStatus: "DONE", imageUrl: "https://suzitee.com/og.jpg" });
  });

  it("fails notes cut off by a restart instead of repeating them", async () => {
    const store = new InMemoryAdResearchStore();
    await store.upsertRows(parseResearchTab(tab), "2026-12-07T00:00:00.000Z");
    const claimed = await store.claimNextAnalysis("2026-12-07T00:01:00.000Z");
    const service = new AdResearchService({ store, products: async () => [], analyst: { analyze: async () => analysis("none") } });
    expect(await service.failInterrupted()).toBe(1);
    expect(await store.get(claimed!.id)).toMatchObject({ analysisStatus: "FAILED", analysisError: "Stopped by a restart. Click Analyze again." });
    await expect(new AdResearchService({ store, products: async () => [] }).sync()).rejects.toThrow("not set up");
  });
});

describe("Ad Research providers", () => {
  it("asks Claude once with our products and checks the answer", async () => {
    const requests: any[] = [];
    const client = { beta: { messages: { create: async (request: any) => { requests.push(request); return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(analysis("p1")) }] }; } } } };
    const analyst = new ClaudeAdResearchAnalyst({ apiKey: "k", model: "claude-sonnet-5-5" }, client as never);
    const [row] = parseResearchTab(tab);
    expect(await analyst.analyze(row!, [{ id: "p1", name: "LED Sign", description: "Glows at night", focus: "White back plate" }])).toEqual(analysis("p1"));
    expect(requests).toHaveLength(1);
    expect(requests[0].system).toContain("Never present a voice, caption or person as a real customer");
    expect(JSON.parse(requests[0].messages[0].content).kooleztProducts).toEqual([{ id: "p1", name: "LED Sign", facts: "Glows at night", focus: "White back plate" }]);
    const wrong = new ClaudeAdResearchAnalyst({ apiKey: "k", model: "m" }, { beta: { messages: { create: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ ...analysis("p9") }) }] }) } } } as never);
    await expect(wrong.analyze(row!, [{ id: "p1", name: "LED Sign", description: "x" }])).rejects.toThrow("outside the allowed format");
  });

  it("keeps a card whose notes run a little long, as on 2026-12-06 (5 reasons, long hook, long watch-out)", async () => {
    const longHook = "The first frame shows a stone with a dog's portrait in warm light, which stops anyone who has lost a pet. The caption speaks straight to the owner. It feels personal, quiet and sincere, so people stop scrolling and read the whole caption to the very end before they move on.";
    const longWatchOut = "Do not copy Suzitee's name, wording or the stone design. Do not say the stone is handmade or weatherproof unless our product facts say so. Avoid implying a real customer story, and keep grief language gentle so the ad is not flagged by Meta for sensitive content.";
    expect(longHook.length).toBeGreaterThan(260); expect(longWatchOut.length).toBeGreaterThan(260);
    const long = { ...analysis("p1"), whyItWorks: ["One", "Two", "Three", "Four", "Five"], hook: longHook, watchOut: longWatchOut };
    const analyst = new ClaudeAdResearchAnalyst({ apiKey: "k", model: "m" }, { beta: { messages: { create: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(long) }] }) } } } as never);
    const [row] = parseResearchTab(tab);
    const notes = await analyst.analyze(row!, [{ id: "p1", name: "LED Sign", description: "x" }]);
    expect(notes.whyItWorks).toEqual(["One", "Two", "Three", "Four"]);
    expect(notes.hook.length).toBeLessThanOrEqual(260); expect(notes.hook).toMatch(/\.$/); expect(longHook.startsWith(notes.hook)).toBe(true);
    expect(notes.watchOut.length).toBeLessThanOrEqual(260); expect(longWatchOut.startsWith(notes.watchOut)).toBe(true);
    expect(notes.headline).toBe(analysis("p1").headline);
  });

  it("never cuts ad-ready text: a long headline, primary text or hook line still fails", async () => {
    const [row] = parseResearchTab(tab);
    for (const bad of [{ headline: "x".repeat(41) }, { primaryText: "y ".repeat(201) }, { hookLines: ["ok one", "ok two", "z".repeat(91)] }]) {
      const analyst = new ClaudeAdResearchAnalyst({ apiKey: "k", model: "m" }, { beta: { messages: { create: async () => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ ...analysis("p1"), ...bad }) }] }) } } } as never);
      await expect(analyst.analyze(row!, [{ id: "p1", name: "LED Sign", description: "x" }])).rejects.toThrow("outside the allowed format");
    }
    expect((fitResearchNotes({ ...analysis("p1"), hookLines: ["a", "b", "c", "d", "e", "f"] }) as AdResearchAnalysis).hookLines).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("shortens a note at a sentence end, else at a word with an ellipsis, and leaves short notes alone", () => {
    expect(shortenNote("  Short note.  ", 50)).toBe("Short note.");
    expect(shortenNote("First sentence is here. Second one runs on and on.", 36)).toBe("First sentence is here.");
    const cut = shortenNote("one two three four five six seven eight nine ten eleven", 30);
    expect(cut.length).toBeLessThanOrEqual(30); expect(cut.endsWith("\u2026")).toBe(true); expect(cut).toBe("one two three four five six\u2026");
  });

  it("reads every tab of the sheet with the service account", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    const urls: string[] = [];
    const http = (async (input: URL | string) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("oauth2")) return Response.json({ access_token: "t", expires_in: 3600 });
      if (url.includes("batchGet")) return Response.json({ valueRanges: [{ values: [["Date", "06-12-2026"]] }, {}] });
      return Response.json({ sheets: [{ properties: { title: "Week 07-12" } }, { properties: { title: "Bob's tab" } }] });
    }) as typeof fetch;
    const reader = new GoogleSheetsReader({ account: { client_email: "r@x.iam.gserviceaccount.com", private_key: privateKey }, spreadsheetId: "18g_WkfnhZR6psPFdjB5F-kzEadWjdBQDLgQ29AxnJ5I", fetch: http });
    expect(await reader.readTabs()).toEqual([{ title: "Week 07-12", rows: [["Date", "06-12-2026"]] }, { title: "Bob's tab", rows: [] }]);
    expect(decodeURIComponent(urls[2]!)).toContain("ranges='Bob''s tab'!A1:Z500");
    const denied = new GoogleSheetsReader({ account: { client_email: "r@x.iam.gserviceaccount.com", private_key: privateKey }, spreadsheetId: "18g_WkfnhZR6psPFdjB5F-kzEadWjdBQDLgQ29AxnJ5I", fetch: (async (input: URL | string) => String(input).includes("oauth2") ? Response.json({ access_token: "t" }) : Response.json({ error: { message: "The caller does not have permission" } }, { status: 403 })) as typeof fetch });
    await expect(denied.readTabs()).rejects.toThrow("Share the sheet with r@x.iam.gserviceaccount.com");
  });
});
