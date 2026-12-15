import type { PlacePhoto } from "@koolezt/domain";

const API = "https://commons.wikimedia.org/w/api.php";
const USER_AGENT = "koolezt-creative-factory/1.0 (place videos)";
/** Licences a video may show with a credit: public domain, CC0, CC BY and CC BY-SA (any version). Never NC, ND or fair use. */
export function freeLicence(licence: string): boolean {
  const name = licence.trim();
  if (/\b(NC|ND)\b|non-?commercial|no ?deriv|fair use/i.test(name)) return false;
  return /^public domain$/i.test(name) || /^PD\b/i.test(name) || /^CC0\b/i.test(name) || /^CC BY(-SA)? \d/i.test(name) || /^CC BY(-SA)?$/i.test(name);
}

const plain = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/&#0?39;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
/** The author as a short credit; e-mail addresses are never shown. */
export function creditAuthor(artist: string): string {
  const name = plain(artist).replace(/\S+@\S+/g, "").replace(/\s+/g, " ").trim();
  return name.length > 60 ? `${name.slice(0, 57).trim()}…` : name;
}

type ImageInfo = { title: string; imageinfo?: { thumburl?: string; descriptionurl?: string; mime?: string; width?: number; height?: number; extmetadata?: Record<string, { value?: string }> }[] };
type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Finds free-licence photos of a place on Wikimedia Commons for the search terms the research agent suggests. Only
 * bitmap photos at least 600 px wide whose Commons licence passes freeLicence() are kept, with author, date and
 * description from Commons itself. Not a paid call; a busy answer (429) is waited out once.
 */
export class CommonsPhotoFinder {
  constructor(private readonly d: Readonly<{ fetch?: Fetcher; pauseMs?: number; maxPhotos?: number }> = {}) {}

  private async api(params: Record<string, string>): Promise<{ query?: { search?: { title?: unknown }[]; pages?: ImageInfo[] } }> {
    const url = `${API}?${new URLSearchParams({ ...params, format: "json", formatversion: "2", maxlag: "5" })}`;
    const get = this.d.fetch ?? fetch;
    for (let attempt = 0; attempt < 2; attempt++) {
      await new Promise((done) => setTimeout(done, this.d.pauseMs ?? 800));
      const response = await get(url, { headers: { "User-Agent": USER_AGENT } });
      if (response.status === 429 && attempt === 0) { await new Promise((done) => setTimeout(done, (this.d.pauseMs ?? 800) * 10)); continue; }
      if (!response.ok) throw new Error(`Wikimedia Commons answered HTTP ${response.status}.`);
      return (await response.json()) as { query?: { search?: { title?: unknown }[]; pages?: ImageInfo[] } };
    }
    throw new Error("Wikimedia Commons is busy.");
  }

  async find(terms: readonly string[]): Promise<PlacePhoto[]> {
    const titles: string[] = [];
    for (const term of terms.slice(0, 6)) {
      const found = await this.api({ action: "query", list: "search", srsearch: `${term} filetype:bitmap`, srnamespace: "6", srlimit: "12" }).catch(() => undefined);
      for (const hit of found?.query?.search ?? []) if (typeof hit.title === "string" && !titles.includes(hit.title)) titles.push(hit.title);
    }
    const photos: PlacePhoto[] = [];
    for (let start = 0; start < titles.length; start += 20) {
      const info = await this.api({
        action: "query", prop: "imageinfo", titles: titles.slice(start, start + 20).join("|"), iiprop: "url|mime|size|extmetadata", iiurlwidth: "1100",
        iiextmetadatafilter: "LicenseShortName|Artist|DateTimeOriginal|ImageDescription|ObjectName"
      }).catch(() => undefined);
      for (const page of (info?.query?.pages ?? []) as ImageInfo[]) {
        const image = page.imageinfo?.[0];
        const meta = image?.extmetadata ?? {};
        const licence = plain(meta.LicenseShortName?.value ?? "");
        if (!image?.thumburl || !image.descriptionurl || !/^image\/(jpeg|png)$/.test(image.mime ?? "") || (image.width ?? 0) < 600 || !freeLicence(licence)) continue;
        const author = creditAuthor(meta.Artist?.value ?? "") || "Unknown author";
        const description = plain(meta.ImageDescription?.value ?? meta.ObjectName?.value ?? page.title.replace(/^File:/, "")).slice(0, 300);
        photos.push({
          id: `p${photos.length + 1}`, title: page.title, pageUrl: image.descriptionurl, imageUrl: image.thumburl, licence, author,
          date: plain(meta.DateTimeOriginal?.value ?? "").slice(0, 40), description, credit: `${author} · ${licence} · Wikimedia Commons`
        });
        if (photos.length >= (this.d.maxPhotos ?? 24)) return photos;
      }
    }
    return photos;
  }

  /** The photo's bytes (the 1100 px copy Commons serves). */
  async download(photo: Readonly<{ imageUrl: string }>): Promise<Uint8Array> {
    if (!/^https:\/\/upload\.wikimedia\.org\//.test(photo.imageUrl)) throw new Error("Only Wikimedia Commons photos are downloaded.");
    const response = await (this.d.fetch ?? fetch)(photo.imageUrl, { headers: { "User-Agent": USER_AGENT } });
    if (!response.ok) throw new Error(`The photo could not be downloaded (HTTP ${response.status}).`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength < 2_000 || bytes.byteLength > 15_000_000) throw new Error("The photo download was not a usable image.");
    return bytes;
  }
}
