/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from "vitest";
import { BreedVideoService, breedName, buildBreedFactSheet, isoWeek, parseBreedList, sourceSite } from "@koolezt/application";
import { InMemoryBreedVideoStore } from "@koolezt/infrastructure";
import { BreedResearchError, breedSourcesOf, ClaudeBreedResearcher } from "@koolezt/providers";
import type { BreedResearchDraft, BreedSource, Product } from "@koolezt/domain";

const AKC = "https://www.akc.org/dog-breeds/french-bulldog/";
const VET = "https://www.vet.cornell.edu/breeds/french-bulldog";
const VET2 = "https://cornell.edu/frenchies";
const UK = "https://www.thekennelclub.org.uk/breeds/french-bulldog";
const BLOG = "https://a-z-animals.com/animals/french-bulldog/";
const sources: BreedSource[] = [AKC, VET, VET2, UK, BLOG].map((url) => ({ url, title: `Page ${url}` }));
const draft = (productId?: string): BreedResearchDraft => ({
  facts: [
    { id: "f1", topic: "ORIGIN", fact: "Bred from small English bulldogs taken to France by lace workers.", sourceUrls: [AKC, UK], agreement: "AGREE" },
    { id: "f2", topic: "LIFESPAN", fact: "They usually live 10 to 12 years.", sourceUrls: [AKC, BLOG], agreement: "DISAGREE", note: "A-Z Animals also says 5 years." },
    { id: "f3", topic: "HEALTH", fact: "Their short noses make breathing in heat hard.", sourceUrls: [AKC, VET], agreement: "AGREE" },
    { id: "f4", topic: "FUN_FACT", fact: "Most cannot swim.", sourceUrls: [VET, VET2], agreement: "AGREE" },
    { id: "f5", topic: "COAT", fact: "Bat ears are a breed standard.", sourceUrls: [UK, "https://invented.example/page"], agreement: "AGREE" },
    { id: "f6", topic: "SIZE", fact: "Under 28 pounds.", sourceUrls: [AKC, UK], agreement: "AGREE" },
    { id: "f6", topic: "SIZE", fact: "Duplicate id is ignored.", sourceUrls: [AKC, UK], agreement: "AGREE" },
    { id: "f7", topic: "TEMPERAMENT", fact: "They bond closely with their people.", sourceUrls: [AKC, VET], agreement: "AGREE" },
    { id: "f8", topic: "FUN_FACT", fact: "Bat ears are their trademark.", sourceUrls: [AKC, UK], agreement: "AGREE" }
  ],
  scripts: [
    { angle: "Where they come from", hook: "Why do Frenchies snore so loudly?", ending: "Follow for more breed facts!", ...(productId ? { productId } : {}), beats: [
      { text: "Their roots are English, not French.", factIds: ["f1"] },
      { text: "Flat faces make hot days hard.", factIds: ["f3"] },
      { text: "They live five years.", factIds: ["f2"] }
    ] },
    { angle: "Life with one", hook: "Thinking of getting a Frenchie?", ending: "Tag a Frenchie lover!", beats: [
      { text: "They weigh under 28 pounds.", factIds: ["f6"] },
      { text: "Heat is hard on their short noses.", factIds: ["f3"] },
      { text: "They stick to their people.", factIds: ["f7"] }
    ] },
    { angle: "Fun facts", hook: "Three things about Frenchies", ending: "Which surprised you?", beats: [
      { text: "Most cannot swim.", factIds: ["f4"] },
      { text: "Bat ears are a must.", factIds: ["f5"] },
      { text: "Those ears are their trademark.", factIds: ["f8"] }
    ] }
  ]
});
const product = (id: string, active = true): Product => ({ id, name: `Sign ${id}`, slug: id, active, description: "Personalized dog sign", claims: [], defaultCta: "Shop now", assets: [], createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" });
const usage = { model: "claude-opus-5-5", inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, webSearches: 3, webFetches: 2 };

describe("breed fact checks", () => {
  it("cleans breed names, reads a pasted list, counts a website once and names the week", () => {
    expect(breedName("  french   bulldog ")).toBe("French Bulldog");
    expect(breedName("Chien-Loup tchécoslovaque")).toBe("Chien-Loup tchécoslovaque");
    for (const bad of ["x", "<script>", "1234", "a".repeat(81)]) expect(() => breedName(bad)).toThrow(/letters only/);
    expect(parseBreedList("1. beagle\n- Pug\n\n  pug  \n<b>\r\nFrench Bulldog\n")).toEqual({ names: ["Beagle", "Pug", "French Bulldog"], invalid: ["<b>"] });
    expect(sourceSite(VET)).toBe("cornell.edu");
    expect(sourceSite(VET2)).toBe("cornell.edu");
    expect(sourceSite(UK)).toBe("thekennelclub.org.uk");
    expect(sourceSite("not a url")).toBeUndefined();
    expect(isoWeek(new Date("2026-12-08T09:00:00Z"))).toBe("2026-W50");
    expect(isoWeek(new Date("2027-01-01T09:00:00Z"))).toBe("2026-W53");
    expect(isoWeek(new Date("2024-12-30T09:00:00Z"))).toBe("2025-W01");
  });

  it("verifies a fact only when two websites the agent really found agree, and gives each video its own checked facts", () => {
    const sheet = buildBreedFactSheet({ species: "DOG", breed: "French Bulldog", draft: draft("p1"), sources, productIds: ["p1"] });
    const status = Object.fromEntries(sheet.facts.map((fact) => [fact.id, fact.status]));
    expect(status).toEqual({ f1: "VERIFIED", f2: "CONFLICT", f3: "VERIFIED", f4: "ONE_SOURCE", f5: "ONE_SOURCE", f6: "VERIFIED", f7: "VERIFIED", f8: "VERIFIED" });
    // A URL Claude wrote but never found is not a source.
    expect(sheet.facts.find((fact) => fact.id === "f5")!.sources.map((source) => source.url)).toEqual([UK]);
    expect(sheet.facts.find((fact) => fact.id === "f2")!.note).toContain("5 years");
    expect(sheet.scripts.map((script) => script.angle)).toEqual(["Where they come from", "Life with one"]);
    expect(sheet.scripts[0]).toMatchObject({ productId: "p1", words: 23, seconds: 9.2, dropped: ["They live five years."] });
    expect(sheet.scripts[0]!.beats.map((beat) => beat.factIds[0])).toEqual(["f1", "f3"]);
    // f3 was already used by the first video.
    expect(sheet.scripts[1]).toMatchObject({ dropped: ["Heat is hard on their short noses."] });
    expect(sheet.scripts[1]!.beats.map((beat) => beat.factIds[0])).toEqual(["f6", "f7"]);
    expect(sheet.skippedScripts).toEqual([{ angle: "Fun facts", reason: "Only 1 line used checked facts that no other video uses." }]);
    expect(sheet.sourcesSeen).toBe(5);
  });

  it("fails when no script has enough checked facts, and drops a product that is not ours", () => {
    const thin = draft();
    expect(() => buildBreedFactSheet({ species: "DOG", breed: "French Bulldog", draft: { ...thin, scripts: [thin.scripts[2]!] }, sources, productIds: [] })).toThrow(/No script had enough facts/);
    expect(buildBreedFactSheet({ species: "DOG", breed: "French Bulldog", draft: draft("elsewhere"), sources, productIds: ["p1"] }).scripts[0]!.productId).toBeUndefined();
  });
});

describe("Marketing Agent for breed videos", () => {
  const setup = (research: (input: any) => Promise<any>, start = "2026-12-08T09:00:00.000Z") => {
    const store = new InMemoryBreedVideoStore();
    const calls: any[] = [];
    let now = new Date(start);
    const service = new BreedVideoService({
      store, products: async () => [product("p1"), product("old", false)],
      researcher: { model: "claude-opus-5-5", research: async (input) => { calls.push(input); return research(input); } },
      now: () => now
    });
    return { store, service, calls, later: (ms: number) => { now = new Date(now.getTime() + ms); } };
  };

  it("researches one breed, and the owner approves its videos one by one", async () => {
    const { service, calls, later } = setup(async () => ({ draft: draft(), sources, usage }));
    const added = await service.add("DOG", " french bulldog ", "owner@koolezt.com");
    expect(added).toMatchObject({ breed: "French Bulldog", status: "PENDING", requestedBy: "owner@koolezt.com", position: 1 });
    await expect(service.add("DOG", "French Bulldog", "owner@koolezt.com")).rejects.toThrow(/already on the list/);
    await expect(service.add("CAT", "French Bulldog", "owner@koolezt.com")).resolves.toMatchObject({ species: "CAT", position: 2 });
    await expect(service.approveScript(added.id, 0, "owner@koolezt.com")).rejects.toThrow(/finished fact sheet/);

    expect(await service.researchNext()).toBe(true);
    expect(calls[0]).toMatchObject({ species: "DOG", breed: "French Bulldog", products: [{ id: "p1" }] });
    expect((await service.list())[0]).toMatchObject({ status: "READY", usage });

    later(1000);
    const one = await service.approveScript(added.id, 0, "owner@koolezt.com");
    expect(one.status).toBe("READY");
    expect(one.factSheet!.scripts[0]).toMatchObject({ approvedBy: "owner@koolezt.com", approvedAt: "2026-12-08T09:00:01.000Z" });
    await expect(service.approveScript(added.id, 5, "owner@koolezt.com")).rejects.toThrow(/not found/);
    later(1000);
    expect((await service.approveScript(added.id, 1, "owner@koolezt.com")).status).toBe("APPROVED");

    const again = await service.researchAgain(added.id);
    expect(again.status).toBe("PENDING");
    await expect(service.researchAgain(added.id)).rejects.toThrow(/already researching/);
  });

  it("queues a pasted list and the weekly plan starts the next breeds once per week", async () => {
    const { service, store, calls, later } = setup(async () => ({ draft: draft(), sources, usage }));
    await service.add("DOG", "Pug", "owner@koolezt.com");
    const result = await service.addList("DOG", "beagle\nPug\nborder collie\nboxer\n123", "owner@koolezt.com");
    expect(result).toEqual({ added: 3, existing: ["Pug"], invalid: ["123"] });
    expect((await service.list()).map((item) => [item.breed, item.status, item.position])).toEqual([["Pug", "PENDING", 1], ["Beagle", "QUEUED", 2], ["Border Collie", "QUEUED", 3], ["Boxer", "QUEUED", 4]]);

    expect(await service.runSchedule()).toBe(0);
    await expect(service.setSchedule({ enabled: true, perWeek: 0 })).rejects.toThrow(/1 to 7/);
    await service.setSchedule({ enabled: true, perWeek: 1 });
    expect(await service.status()).toMatchObject({ claude: true, schedule: { enabled: true, perWeek: 1 }, week: "2026-W50" });
    expect(await service.runSchedule()).toBe(1);
    expect(await service.runSchedule()).toBe(0);
    expect((await service.list()).find((item) => item.breed === "Beagle")).toMatchObject({ status: "PENDING", scheduledWeek: "2026-W50" });

    // "Research now" takes a breed out of its turn without counting as the week's breed.
    const boxer = (await service.list()).find((item) => item.breed === "Boxer")!;
    await service.startNow(boxer.id);
    await expect(service.startNow(boxer.id)).rejects.toThrow(/not waiting on the list/);

    while (await service.researchNext()) { /* drain */ }
    expect(calls.map((call) => call.breed)).toEqual(["Pug", "Beagle", "Boxer"]);
    later(7 * 86_400_000);
    expect(await service.runSchedule()).toBe(1);
    expect((await store.list()).find((item) => item.breed === "Border Collie")).toMatchObject({ status: "PENDING", scheduledWeek: "2026-W51" });
    later(7 * 86_400_000);
    expect(await service.runSchedule()).toBe(0);
    await service.setSchedule({ enabled: false, perWeek: 2 });
    expect(await service.runSchedule()).toBe(0);
  });

  it("records a failed run with what it spent and never repeats it by itself", async () => {
    const { service, calls } = setup(async () => { throw new BreedResearchError("BREED_SOURCES_MISSING", "The web search found too few pages about this breed.", usage); });
    const added = await service.add("CAT", "Maine Coon", "owner@koolezt.com");
    expect(await service.researchNext()).toBe(true);
    expect(await service.researchNext()).toBe(false);
    expect(calls).toHaveLength(1);
    expect(await service.list()).toEqual([expect.objectContaining({ id: added.id, status: "FAILED", error: "The web search found too few pages about this breed.", usage })]);
  });

  it("fails research cut off by a restart, and starts nothing when Claude is not set up", async () => {
    const { store, service } = setup(async () => ({ draft: draft(), sources, usage }));
    const added = await service.add("DOG", "Beagle", "owner@koolezt.com");
    await store.claimNext("2026-12-08T09:00:00.000Z");
    await expect(service.remove(added.id)).rejects.toThrow(/already researching/);
    expect(await service.failInterrupted()).toBe(1);
    expect((await store.get(added.id)).error).toMatch(/Research again/);
    await service.remove(added.id);
    expect(await service.list()).toEqual([]);
    const off = new BreedVideoService({ store, products: async () => [] });
    await off.addList("DOG", "Pug", "owner@koolezt.com");
    await off.setSchedule({ enabled: true, perWeek: 1 });
    expect(await off.status()).toMatchObject({ claude: false });
    await expect(off.add("DOG", "Beagle", "owner@koolezt.com")).rejects.toThrow(/not set up/);
    expect(await off.runSchedule()).toBe(0);
    expect(await off.researchNext()).toBe(false);
  });
});

describe("Claude breed researcher", () => {
  const searchBlock = (urls: string[]) => ({ type: "web_search_tool_result", tool_use_id: "s1", caller: { type: "direct" }, content: urls.map((url) => ({ type: "web_search_result", url, title: `Title ${url}`, encrypted_content: "x", page_age: null })) });
  const fetchBlock = (url: string) => ({ type: "web_fetch_tool_result", tool_use_id: "w1", caller: { type: "direct" }, content: { type: "web_fetch_result", url, retrieved_at: null, content: { type: "document", title: "Fetched page", source: { type: "text", media_type: "text/plain", data: "..." } } } });
  const turn = (content: any[], stop_reason: string, searches = 0) => ({ content, stop_reason, usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: searches, web_fetch_requests: 0 } } });
  const script = (n: number, productId = "none") => ({ angle: `Angle ${n}`, hook: "Did you know?", beats: [{ text: "One", factIds: [`f${n}`] }, { text: "Two", factIds: [`f${n + 3}`] }, { text: "Three", factIds: [`f${n + 6}`] }], ending: "Follow us", productId });
  const sheetJson = (urls: string[]) => JSON.stringify({
    facts: Array.from({ length: 12 }, (_, index) => ({ id: `f${index + 1}`, topic: "FUN_FACT", fact: `Fact ${index + 1}`, sourceUrls: urls.slice(0, 2), agreement: "AGREE", note: "" })),
    scripts: [script(1, "p1"), script(2), script(3)]
  });
  const fakeClient = (responses: any[]) => {
    const requests: any[] = [];
    return { requests, client: { messages: { create: async (request: any) => { requests.push(structuredClone(request)); const next = responses.shift(); if (next instanceof Error) throw next; return next; } } } as any };
  };

  it("only counts pages from search results and fetches, never a URL in Claude's text", () => {
    const found = breedSourcesOf([searchBlock([AKC, AKC, "http://insecure.example/"]), fetchBlock(UK), { type: "text", text: `See ${BLOG}`, citations: null }] as any);
    expect(found).toEqual([{ url: AKC, title: `Title ${AKC}` }, { url: UK, title: "Fetched page" }]);
  });

  it("searches the web, resumes a paused turn, then writes facts and three scripts limited to the pages found", async () => {
    const { client, requests } = fakeClient([
      turn([{ type: "text", text: "Searching" }, searchBlock([AKC, VET])], "pause_turn", 2),
      turn([fetchBlock(UK), { type: "text", text: "Notes: English roots (AKC, Kennel Club)." }], "end_turn", 1),
      turn([{ type: "text", text: sheetJson([AKC, UK]) }], "end_turn")
    ]);
    const researcher = new ClaudeBreedResearcher({ apiKey: "test", model: "claude-opus-5-5" }, client);
    const result = await researcher.research({ species: "DOG", breed: "French Bulldog", products: [{ id: "p1", name: "Sign", description: "A sign" }] });
    expect(requests).toHaveLength(3);
    expect(requests[0].tools.map((tool: any) => [tool.type, tool.max_uses, tool.allowed_callers])).toEqual([["web_search_20260318", 10, ["direct"]], ["web_fetch_20260318", 8, ["direct"]]]);
    expect(requests[0].output_config).toEqual({ effort: "medium" });
    expect(requests[0].messages[0].content).toContain("three short fact videos");
    // The paused turn goes back as the assistant message, unchanged and with no extra user message.
    expect(requests[1].messages).toHaveLength(2);
    expect(requests[1].messages[1]).toMatchObject({ role: "assistant", content: [{ type: "text" }, { type: "web_search_tool_result" }] });
    expect(requests[2].tools).toBeUndefined();
    const schema = requests[2].output_config.format.schema;
    expect(schema.properties.facts.items.properties.sourceUrls.items.enum).toEqual([AKC, VET, UK]);
    expect(schema.properties.scripts.items.properties.productId.enum).toEqual(["p1", "none"]);
    expect(JSON.parse(requests[2].messages[0].content).notes).toContain("English roots");
    expect(result.sources.map((source) => source.url)).toEqual([AKC, VET, UK]);
    expect(result.draft.facts[0]).toEqual({ id: "f1", topic: "FUN_FACT", fact: "Fact 1", sourceUrls: [AKC, UK], agreement: "AGREE" });
    expect(result.draft.scripts.map((entry) => entry.productId)).toEqual(["p1", undefined, undefined]);
    expect(result.draft.scripts[1]).not.toHaveProperty("productId");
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
