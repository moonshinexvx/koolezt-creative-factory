import type { BreedNotifier } from "@koolezt/application";

/** Sends the breed autopilot's failure notices to the owner's Telegram chat through a bot. The token is never logged. */
export class TelegramNotifier implements BreedNotifier {
  constructor(private readonly config: Readonly<{ token: string; chatId: string; fetch?: typeof fetch }>) {}

  async send(text: string): Promise<void> {
    let response: Response;
    try {
      response = await (this.config.fetch ?? fetch)(`https://api.telegram.org/bot${this.config.token}/sendMessage`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: this.config.chatId, text: text.slice(0, 4000), disable_web_page_preview: true }), signal: AbortSignal.timeout(15_000)
      });
    } catch {
      throw new Error("Telegram is not answering.");
    }
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { description?: string };
      throw new Error(`Telegram refused the message (HTTP ${response.status}${body.description ? `: ${body.description.slice(0, 200)}` : ""}).`);
    }
  }
}
