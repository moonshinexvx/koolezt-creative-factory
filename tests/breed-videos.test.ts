/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from "vitest";
import { BreedVideoService, breedName, buildBreedFactSheet, sourceSite } from "@koolezt/application";
import { InMemoryBreedVideoStore } from "@koolezt/infrastructure";
import { BreedResearchError, breedSourcesOf, ClaudeBreedResearcher } from "@koolezt/providers";
import type { BreedResearchDraft, BreedSource, Product } from "@koolezt/domain";

const AKC = "https://www.akc.org/dog-breeds/french-bulldog/";
const VET = "https://www.vet.cornell.edu/breeds/french-bulldog";
const VET2 = "https://cornell.edu/frenchies";
const UK = "https://www.thekennelclub.org.uk/breeds/french-bulldog";
const BLOG = "https://a-z-animals.com/animals/french-bulldog/";
const sources: BreedSource[] = [AKC, VET, VET2, UK, BLOG].map((url) => ({ url, title: `Page ${url}` }));
const draft = (overrides: Partial<BreedResearchDraft["script"]> = {}): BreedResearchDraft => ({
  facts: [
    { id: "f1", topic: "ORIGIN", fact: "Bred from small English bulldogs taken to France by lace workers.", sourceUrls: [AKC, UK], agreement: "AGREE" },
    { id: "f2", topic: "LIFESPAN", fact: "They usually live 10 to 12 years.", sourceUrls: [AKC, BLOG], agreement: "DISAGREE", note: "A-Z Animals also says 5 years." },
    { id: "f3", topic: "HEALTH", fact: "Their short noses make breathing in heat hard.", sourceUrls: [AKC, VET], agreement: "AGREE" },
    { id: "f4", topic: "FUN_FACT", fact: "Most cannot swim.", sourceUrls: [VET, VET2], agreement: "AGREE" },
    { id: "f5", topic: "COAT", fact: "Bat ears are a breed standard.", sourceUrls: [UK, "https://invented.example/page"], agreement: "AGREE" },
    { id: "f6", topic: "SIZE", fact: "Under 28 pounds.", sourceUrls: [AKC, UK], agreement: "AGREE" },
    { id: "f6", topic: "SIZE", fact: "Duplicate id is ignored.", sourceUrls: [AKC, UK], agreement: "AGREE" }
  ],
  script: {
    hook: "Why do Frenchies snore so loudly?",
    beats: [
      { text: "Their roots are English, not French.", factIds: ["f1"] },
      { text: "Flat faces make hot days hard.", factIds: ["f3"] },
      { text: "They live five years.", factIds: ["f2"] },
      { text: "Most of them cannot swim.", factIds: ["f4"] },
      { text: "They weigh under 28 pounds.", factIds: ["f6"] }
    ],
    ending: "Follow for more breed facts!",
    ...overrides
  }
});
const product = (id: string, active = true): Product => ({ id, name: `Sign ${id}`, slug: id, active, description: "Personalized dog sign", claims: [], defaultCta: "Shop now", assets: [], createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" });
const usage = { model: "claude-opus-5-5", inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, webSearches: 3, webFetches: 2 };

describe("breed fact checks", () => {
  it("cleans breed names and counts a website once", () => {
    expect(breedName("  French   Bulldog ")).toBe("French Bulldog");
    expect(breedName("Chien-Loup tchécoslovaque")).toBe("Chien-Loup tchécoslovaque");
    for (const bad of ["x", "<script>", "1234", "a".repeat(81)]) expect(() => breedName(bad)).toThrow(/letters only/);
    expect(sourceSite(VET)).toBe("cornell.edu");
    expect(sourceSite(VET2)).toBe("cornell.edu");
    expect(sourceSite(UK)).toBe("thekennelclub.org.uk");
    expect(sourceSite("not a url")).toBeUndefined();
  });

  it("verifies a fact only when two different websites the agent really found agree, and keeps unchecked facts out of the script", () => {
    const sheet = buildBreedFactSheet({ species: "DOG", breed: "French Bulldog", draft: draft({ productId: "p1" }), sources, productIds: ["p1"] });
    const status = Object.fromEntries(sheet.facts.map((fact) => [fact.id, fact.status]));
    expect(status).toEqual({ f1: "VERIFIED", f2: "CONFLICT", f3: "VERIFIED", f4: "ONE_SOURCE", f5: "ONE_SOURCE", f6: "VERIFIED" });
    expect(sheet.facts).toHaveLength(6);
    // A URL Claude wrote but never found is not a source.
    expect(sheet.facts.find((fact) => fact.id === "f5")!.sources.map((source) => source.url)).toEqual([UK]);
    expect(sheet.facts.find((fact) => fact.id === "f2")!.note).toContain("5 years");
    expect(sheet.script.beats.map((beat) => beat.factIds[0])).toEqual(["f1", "f3", "f6"]);
    expect(sheet.droppedBeats).toEqual(["They live five years.", "Most of them cannot swim."]);
    expect(sheet.script.productId).toBe("p1");
    expect(sheet.script.words).toBe(28);
    expect(sheet.script.seconds).toBe(11.2);
    expect(sheet.sourcesSeen).toBe(5);
  });

  it("refuses a script with too few checked lines and drops a product that is not ours", () => {
    const thin = draft();
    expect(() => buildBreedFactSheet({ species: "DOG", breed: "French Bulldog", draft: { ...thin, script: { ...thin.script, beats: thin.script.beats.slice(1, 4) } }, sources, productIds: [] })).toThrow(/Only 1 script line/);
    expect(buildBreedFactSheet({ species: "DOG", breed: "French Bulldog", draft: draft({ productId: "elsewhere" }), sources, productIds: ["p1"] }).script.productId).toBeUndefined();
  });
});

describe("Marketing Agent for breed videos", () => {
  const setup = (research: (input: any) => Promise<any>) => {
    const store = new InMemoryBreedVideoStore();
    const calls: any[] = [];
    const service = new BreedVideoService({
      store, products: async () => [product("p1"), product("old", false)],
      researcher: { model: "claude-opus-5-5", research: async (input) => { calls.push(input); return research(input); } },
      now: () => new Date("2026-12-08T09:00:00.000Z")
    });
    return { store, service, calls };
  };

  it("researches a breed once, lets the owner approve it, and only queues another paid run when asked", async () => {
    const { service, calls } = setup(async () => ({ draft: draft(), sources, usage }));
    const added = await service.add("DOG", " french bulldog ", "owner@koolezt.com");
    expect(added).toMatchObject({ breed: "french bulldog", status: "PENDING", requestedBy: "owner@koolezt.com" });
    await expect(service.add("DOG", "French Bulldog", "owner@koolezt.com")).rejects.toThrow(/already on the list/);
    await expect(service.add("CAT", "French Bulldog", "owner@koolezt.com")).resolves.toMatchObject({ species: "CAT" });
    await expect(service.approve(added.id, "owner@koolezt.com")).rejects.toThrow(/finished fact sheet/);

    expect(await service.researchNext()).toBe(true);
    expect(calls[0]).toMatchObject({ species: "DOG", breed: "french bulldog", products: [{ id: "p1" }] });
    const ready = (await service.list()).find((item) => item.id === added.id)!;
    expect(ready).toMatchObject({ status: "READY", usage });
    expect(ready.factSheet!.script.beats).toHaveLength(3);

    const approved = await service.approve(added.id, "owner@koolezt.com");
    expect(approved).toMatchObject({ status: "APPROVED", approvedBy: "owner@koolezt.com", approvedAt: "2026-12-08T09:00:00.000Z" });
    const again = await service.researchAgain(added.id);
    expect(again.status).toBe("PENDING");
    expect(again.approvedBy).toBeUndefined();
    await expect(service.researchAgain(added.id)).rejects.toThrow(/researching this breed/);
  });

  it("records a failed run with what it spent and never repeats it by itself", async () => {
    const { service, calls } = setup(async () => { throw new BreedResearchError("BREED_SOURCES_MISSING", "The web search found too few pages about this breed.", usage); });
    const added = await service.add("CAT", "Maine Coon", "owner@koolezt.com");
    expect(await service.researchNext()).toBe(true);
    expect(await service.researchNext()).toBe(false);
    expect(calls).toHaveLength(1);
    expect(await service.list()).toEqual([expect.objectContaining({ id: added.id, status: "FAILED", error: "The web search found too few pages about this breed.", usage })]);
  });

  it("fails research cut off by a restart, and refuses breeds when Claude is not set up", async () => {
    const { store, service } = setup(async () => ({ draft: draft(), sources, usage }));
    const added = await service.add("DOG", "Beagle", "owner@koolezt.com");
    await store.claimNext("2026-12-08T09:00:00.000Z");
    await expect(service.remove(added.id)).rejects.toThrow(/researching/);
    expect(await service.failInterrupted()).toBe(1);
    expect((await store.get(added.id)).error).toMatch(/Research again/);
    await service.remove(added.id);
    expect(await service.list()).toEqual([]);
    const off = new BreedVideoService({ store, products: async () => [] });
    expect(off.status()).toEqual({ claude: false });
    await expect(off.add("DOG", "Beagle", "owner@koolezt.com")).rejects.toThrow(/not set up/);
    expect(await off.researchNext()).toBe(false);
  });
});

describe("Claude breed researcher", () => {
  const searchBlock = (urls: string[]) => ({ type: "web_search_tool_result", tool_use_id: "s1", caller: { type: "direct" }, content: urls.map((url) => ({ type: "web_search_result", url, title: `Title ${url}`, encrypted_content: "x", page_age: null })) });
  const fetchBlock = (url: string) => ({ type: "web_fetch_tool_result", tool_use_id: "w1", caller: { type: "direct" }, content: { type: "web_fetch_result", url, retrieved_at: null, content: { type: "document", title: "Fetched page", source: { type: "text", media_type: "text/plain", data: "..." } } } });
  const turn = (content: any[], stop_reason: string, searches = 0) => ({ content, stop_reason, usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: searches, web_fetch_requests: 0 } } });
  const sheetJson = (urls: string[]) => JSON.stringify({
    facts: Array.from({ length: 6 }, (_, index) => ({ id: `f${index + 1}`, topic: "FUN_FACT", fact: `Fact ${index + 1}`, sourceUrls: urls.slice(0, 2), agreement: "AGREE", note: "" })),
    script: { hook: "Did you know?", beats: [{ text: "One", factIds: ["f1"] }, { text: "Two", factIds: ["f2"] }, { text: "Three", factIds: ["f3"] }], ending: "Follow us", productId: "none" }
  });
  const fakeClient = (responses: any[]) => {
    const requests: any[] = [];
    return { requests, client: { messages: { create: async (request: any) => { requests.push(structuredClone(request)); const next = responses.shift(); if (next instanceof Error) throw next; return next; } } } as any };
  };

  it("only counts pages from search results and fetches, never a URL in Claude's text", () => {
    const found = breedSourcesOf([searchBlock([AKC, AKC, "http://insecure.example/"]), fetchBlock(UK), { type: "text", text: `See ${BLOG}`, citations: null }] as any);
    expect(found).toEqual([{ url: AKC, title: `Title ${AKC}` }, { url: UK, title: "Fetched page" }]);
  });

  it("searches the web, resumes a paused turn, then writes the fact sheet limited to the pages found", async () => {
    const { client, requests } = fakeClient([
      turn([{ type: "text", text: "Searching" }, searchBlock([AKC, VET])], "pause_turn", 2),
      turn([fetchBlock(UK), { type: "text", text: "Notes: English roots (AKC, Kennel Club)." }], "end_turn", 1),
      turn([{ type: "text", text: sheetJson([AKC, UK]) }], "end_turn")
    ]);
    const researcher = new ClaudeBreedResearcher({ apiKey: "test", model: "claude-opus-5-5" }, client);
    const result = await researcher.research({ species: "DOG", breed: "French Bulldog", products: [{ id: "p1", name: "Sign", description: "A sign" }] });
    expect(requests).toHaveLength(3);
    expect(requests[0].tools.map((tool: any) => [tool.type, tool.allowed_callers])).toEqual([["web_search_20260318", ["direct"]], ["web_fetch_20260318", ["direct"]]]);
    expect(requests[0].output_config).toEqual({ effort: "medium" });
    // The paused turn goes back as the assistant message, unchanged and with no extra user message.
    expect(requests[1].messages).toHaveLength(2);
    expect(requests[1].messages[1]).toMatchObject({ role: "assistant", content: [{ type: "text" }, { type: "web_search_tool_result" }] });
    expect(requests[2].tools).toBeUndefined();
    const schema = requests[2].output_config.format.schema;
    expect(schema.properties.facts.items.properties.sourceUrls.items.enum).toEqual([AKC, VET, UK]);
    expect(schema.properties.script.properties.productId.enum).toEqual(["p1", "none"]);
    expect(JSON.parse(requests[2].messages[0].content).notes).toContain("English roots");
    expect(result.sources.map((source) => source.url)).toEqual([AKC, VET, UK]);
    expect(result.draft.facts[0]).toEqual({ id: "f1", topic: "FUN_FACT", fact: "Fact 1", sourceUrls: [AKC, UK], agreement: "AGREE" });
    expect(result.draft.script.productId).toBeUndefined();
    expect(result.usage).toEqual({ model: "claude-opus-5-5", inputTokens: 3000, outputTokens: 600, cacheReadTokens: 300, webSearches: 3, webFetches: 0 });
  });

  it("fails without retrying and reports the spend when Claude refuses or finds too little", async () => {
    const refused = fakeClient([turn([searchBlock([AKC, VET]), { type: "text", text: "Notes" }], "end_turn", 1), turn([], "refusal")]);
    const error = await new ClaudeBreedResearcher({ apiKey: "test", model: "claude-opus-5-5" }, refused.client).research({ species: "CAT", breed: "Sphynx", products: [] }).catch((reason) => reason);
    expect(error).toBeInstanceOf(BreedResearchError);
    expect(error.message).toMatch(/declined/);
    expect(error.usage).toMatchObject({ inputTokens: 2000, webSearches: 1 });
    expect(refused.requests).toHaveLength(2);

    const thin = fakeClient([turn([{ type: "text", text: "Nothing found" }], "end_turn")]);
    await expect(new ClaudeBreedResearcher({ apiKey: "test", model: "claude-opus-5-5" }, thin.client).research({ species: "CAT", breed: "Sphynx", products: [] })).rejects.toThrow(/too few pages/);
    expect(thin.requests).toHaveLength(1);

    const down = fakeClient([new Error("overloaded")]);
    await expect(new ClaudeBreedResearcher({ apiKey: "test", model: "claude-opus-5-5" }, down.client).research({ species: "CAT", breed: "Sphynx", products: [] })).rejects.toThrow(/could not research the breed: overloaded/);
    expect(down.requests).toHaveLength(1);
  });
});
