import { useState } from "react";
import { api } from "./api.js";

/**
 * Sends a finished video to Koolezt Publisher with the Pages to post to and the caption. Publisher holds it for
 * approval, then posts it at its daily time (and makes the paused draft ad when that is set up there).
 */
export function SendToPublisher({ video }: Readonly<{ video: any }>) {
  const copy = video.plan?.adCopy;
  const [open, setOpen] = useState(false);
  const [accounts, setAccounts] = useState<any[]>();
  const [chosen, setChosen] = useState<string[]>([]);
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
      await api(`/api/videos/${video.id}/send-to-publisher`, "POST", { accountIds: chosen, caption, ...(headline.trim() ? { headline } : {}), ...(linkUrl.trim() ? { linkUrl: linkUrl.trim() } : {}) });
      setSent("Sent. Approve it in Publisher → Posts → Needs approval; it then posts at Publisher's daily time.");
      setOpen(false);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not send to Publisher."); } finally { setWorking(false); }
  };
  if (!open) return <>
    <button type="button" onClick={() => void start()}>Send to Publisher</button>
    {sent && <p className="notice small" role="status">{sent}</p>}
  </>;
  return <div className="card publisher-send">
    <h4>Send to Publisher</h4>
    {!accounts && !error && <p className="muted small">Loading Pages…</p>}
    {accounts && (accounts.length ? <fieldset><legend>Post to</legend>{accounts.map((account) => <label key={account.id} className="check">
      <input type="checkbox" checked={chosen.includes(account.id)} onChange={(event) => setChosen(event.target.checked ? [...chosen, account.id] : chosen.filter((id) => id !== account.id))} />
      {account.platform === "INSTAGRAM" ? "Instagram" : "Facebook"} · {account.name}</label>)}</fieldset>
      : <p className="muted small">No Pages are turned on in Publisher's Accounts.</p>)}
    {copy?.primaryTexts?.length > 1 && <p className="small">Caption from the ad copy: {copy.primaryTexts.map((text: string, index: number) => <button key={index} type="button" className="link-button" onClick={() => setCaption(text)}>version {index + 1}</button>)}</p>}
    <label>Caption <small className="muted">{caption.length}/2200</small><textarea rows={5} maxLength={2200} value={caption} onChange={(event) => setCaption(event.target.value)} /></label>
    <label>Ad headline (for the draft ad)<input value={headline} maxLength={255} onChange={(event) => setHeadline(event.target.value)} /></label>
    <label>Product link (for the draft ad; empty uses Publisher's default)<input type="url" value={linkUrl} placeholder="https://www.koolezt.com/products/…" onChange={(event) => setLinkUrl(event.target.value)} /></label>
    <div className="winner-actions">
      <button className="primary" type="button" disabled={working || !chosen.length || !caption.trim()} onClick={() => void send()}>{working ? "Sending…" : `Send to ${chosen.length || "no"} Page${chosen.length === 1 ? "" : "s"}`}</button>
      <button type="button" disabled={working} onClick={() => setOpen(false)}>Close</button>
    </div>
    {error && <p className="error small" role="alert">{error}</p>}
  </div>;
}
