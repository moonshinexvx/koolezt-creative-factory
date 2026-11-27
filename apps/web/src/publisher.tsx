import { useState } from "react";
import { api } from "./api.js";

/**
 * Sends a finished video to Koolezt Publisher as an ad post: never shown on the Page, it runs as the chosen Facebook
 * Page (and Instagram account) once approved in Publisher, ready for Ads Manager's "Use existing post".
 */
export function SendToPublisher({ video }: Readonly<{ video: any }>) {
  const copy = video.plan?.adCopy;
  const [open, setOpen] = useState(false);
  const [accounts, setAccounts] = useState<any[]>();
  const [pageId, setPageId] = useState("");
  const [instagramId, setInstagramId] = useState("");
  const [caption, setCaption] = useState<string>(copy?.primaryTexts?.[0] ?? "");
  const [headline, setHeadline] = useState<string>(copy?.headlines?.[0] ?? "");
  const [linkUrl, setLinkUrl] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState("");
  const start = async () => {
    setOpen(true); setError(""); setSent("");
    if (accounts) return;
    try { setAccounts(await api("/api/publisher/accounts")); } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not reach Publisher."); }
  };
  const send = async () => {
    setWorking(true); setError("");
    try {
      await api(`/api/videos/${video.id}/send-to-publisher`, "POST", { accountIds: [pageId, ...(instagramId ? [instagramId] : [])], caption, ...(headline.trim() ? { headline } : {}), ...(linkUrl.trim() ? { linkUrl: linkUrl.trim() } : {}) });
      setSent("Sent. Approve it in Publisher → Posts → Needs approval to make the ad post; it is never shown on the Page.");
      setOpen(false);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not send to Publisher."); } finally { setWorking(false); }
  };
  if (!open) return <>
    <button type="button" onClick={() => void start()}>Send to Publisher</button>
    {sent && <p className="notice small" role="status">{sent}</p>}
  </>;
  return <div className="card publisher-send">
    <h4>Send to Publisher as an ad post</h4>
    <p className="muted small">Ad posts are never shown on the Page. After approval in Publisher, use it in Ads Manager with "Use existing post".</p>
    {!accounts && !error && <p className="muted small">Loading Pages…</p>}
    {accounts && (accounts.some((account) => account.platform === "FACEBOOK_PAGE") ? <>
      <label>Ad post as Facebook Page<select value={pageId} onChange={(event) => setPageId(event.target.value)}><option value="">Choose a Page</option>{accounts.filter((account) => account.platform === "FACEBOOK_PAGE").map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}</select></label>
      <label>Instagram account (optional)<select value={instagramId} onChange={(event) => setInstagramId(event.target.value)}><option value="">None</option>{accounts.filter((account) => account.platform === "INSTAGRAM").map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}</select></label>
    </> : <p className="muted small">No Facebook Page is turned on in Publisher's Accounts.</p>)}
    {copy?.primaryTexts?.length > 1 && <p className="small">Caption from the ad copy: {copy.primaryTexts.map((text: string, index: number) => <button key={index} type="button" className="link-button" onClick={() => setCaption(text)}>version {index + 1}</button>)}</p>}
    <label>Caption <small className="muted">{caption.length}/2200</small><textarea rows={5} maxLength={2200} value={caption} onChange={(event) => setCaption(event.target.value)} /></label>
    <label>Ad headline<input value={headline} maxLength={255} onChange={(event) => setHeadline(event.target.value)} /></label>
    <label>Product link (empty uses Publisher's default)<input type="url" value={linkUrl} placeholder="https://www.koolezt.com/products/…" onChange={(event) => setLinkUrl(event.target.value)} /></label>
    <div className="winner-actions">
      <button className="primary" type="button" disabled={working || !pageId || !caption.trim()} onClick={() => void send()}>{working ? "Sending…" : "Send as ad post"}</button>
      <button type="button" disabled={working} onClick={() => setOpen(false)}>Close</button>
    </div>
    {error && <p className="error small" role="alert">{error}</p>}
  </div>;
}
