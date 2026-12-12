// Prints the chat ID for TELEGRAM_CHAT_ID: send any message to your bot in Telegram first, then run
//   pnpm telegram:chat-id
// in the app folder. It reads TELEGRAM_BOT_TOKEN from .env.production and prints only chat IDs and names.
import { readFileSync } from "node:fs";

const line = readFileSync(".env.production", "utf8").split(/\r?\n/).find((item) => item.startsWith("TELEGRAM_BOT_TOKEN="));
const token = line?.slice("TELEGRAM_BOT_TOKEN=".length).trim().replace(/^["']|["']$/g, "");
if (!token) { console.log("TELEGRAM_BOT_TOKEN is not in .env.production yet."); process.exit(1); }
const response = await fetch(`https://api.telegram.org/bot${token}/getUpdates`);
if (!response.ok) { console.log(`Telegram refused the token (HTTP ${response.status}). Check TELEGRAM_BOT_TOKEN.`); process.exit(1); }
const chats = new Map<number, string>();
type Chat = { id: number; title?: string; first_name?: string; last_name?: string; username?: string };
for (const update of ((await response.json()) as { result?: { message?: { chat: Chat }; channel_post?: { chat: Chat }; my_chat_member?: { chat: Chat } }[] }).result ?? []) {
  const chat = (update.message ?? update.channel_post ?? update.my_chat_member)?.chat;
  if (chat) chats.set(chat.id, chat.title ?? ([chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.username || ""));
}
if (!chats.size) console.log("No messages yet: send any message to your bot in Telegram, then run this again.");
for (const [id, name] of chats) console.log(`TELEGRAM_CHAT_ID=${id}   (${name})`);
