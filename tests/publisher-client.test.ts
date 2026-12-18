import { describe, expect, it } from "vitest";
import { PublisherClient } from "../apps/api/src/publisher.js";

describe("Publisher client", () => {
  it("sends the intake key, lists Pages and sends a video with the chosen Pages", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(url.endsWith("/accounts") ? [{ id: "a1", platform: "FACEBOOK_PAGE", name: "Dog Cat Lovers" }] : { id: "p1", status: "NEEDS_APPROVAL" }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new PublisherClient({ url: "http://127.0.0.1:3300/", key: "secret-key", fetch: fake });
    expect(await client.accounts()).toEqual([{ id: "a1", platform: "FACEBOOK_PAGE", name: "Dog Cat Lovers" }]);
    expect(await client.send({ ref: "cf-video:v1", title: "Glow", caption: "Lights up", videoUrl: "https://bucket.s3.amazonaws.com/v.mp4", accountIds: ["a1"] })).toEqual({ id: "p1", status: "NEEDS_APPROVAL" });
    expect(calls.map((call) => call.url)).toEqual(["http://127.0.0.1:3300/api/intake/accounts", "http://127.0.0.1:3300/api/intake/kcf"]);
    expect(calls.every((call) => (call.init.headers as Record<string, string>)["x-publisher-key"] === "secret-key")).toBe(true);
    expect(JSON.parse(String(calls[1]!.init.body))).toMatchObject({ ref: "cf-video:v1", accountIds: ["a1"] });
  });

  it("explains Publisher's refusal and an unreachable Publisher", async () => {
    const refusing = new PublisherClient({ url: "http://127.0.0.1:3300", key: "k", fetch: (async () => new Response(JSON.stringify({ message: "Add a Creative Factory source in Publisher first." }), { status: 404 })) as unknown as typeof fetch });
    await expect(refusing.accounts()).rejects.toMatchObject({ code: "PUBLISHER_REFUSED", message: "Publisher: Add a Creative Factory source in Publisher first." });
    // An earlier version already approved there gets its own code, so a remake can go as a new post.
    const approved = new PublisherClient({ url: "http://127.0.0.1:3300", key: "k", fetch: (async () => new Response(JSON.stringify({ error: "ALREADY_APPROVED", message: "This video is already approved in Publisher." }), { status: 409 })) as unknown as typeof fetch });
    await expect(approved.send({ ref: "cf-video:v1", title: "t", caption: "c", videoUrl: "https://b.s3.amazonaws.com/v.mp4", accountIds: ["a1"] })).rejects.toMatchObject({ code: "PUBLISHER_ALREADY_APPROVED" });
    const down = new PublisherClient({ url: "http://127.0.0.1:3300", key: "k", fetch: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch });
    await expect(down.accounts()).rejects.toMatchObject({ code: "PUBLISHER_UNREACHABLE" });
  });
});
