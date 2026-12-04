/**
 * Hearthside: which message channels a companion is being reached on, read from
 * its own chat.
 *
 * A companion's bot does not have to run on this computer. It can be connected
 * through Letta on another one, or run on the person's own server, and then
 * nothing on this computer has a record of it — so Channels said "Not set up"
 * and offered to connect a bot that was already answering (3 Dec).
 *
 * The chat does have a record. Every message that arrives through a channel is
 * wrapped by whatever delivered it in `<channel-notification source="…">`, and
 * that wrapper travels with the message whichever computer the bot is on. So a
 * recent one for a channel this computer has no bot on means: that channel is
 * connected somewhere else.
 *
 * It is evidence of use, not an inventory: a bot that is connected elsewhere
 * and has not received anything yet cannot be seen this way.
 */

/** How far back a channel message still counts as "this channel is in use". */
export const CHANNEL_ACTIVITY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

type Wire = Record<string, unknown>;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part && typeof part === "object" && typeof (part as Wire).text === "string" ? (part as Wire).text as string : "")).join("\n");
}

/** The channel a wrapper names, as one of the ids Channels shows; anything else is ignored. */
function channelOf(source: string): "telegram" | "discord" | null {
  const value = source.toLowerCase();
  return value.includes("discord") ? "discord" : value.includes("telegram") ? "telegram" : null;
}

/**
 * The newest channel-delivered message per channel, as an ISO time.
 *
 * Only messages a person sent count: a companion quoting the wrapper back in a
 * reply is not a delivery. A message with no readable time is skipped rather
 * than treated as "just now".
 */
export function latestChannelActivity(messages: Wire[], now = Date.now()): Record<string, string> {
  const latest: Record<string, number> = {};
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const kind = typeof message.message_type === "string" ? message.message_type : typeof message.role === "string" ? message.role : "";
    if (kind !== "user_message" && kind !== "user") continue;
    const stamp = typeof message.date === "string" ? message.date : typeof message.created_at === "string" ? message.created_at : "";
    const at = Date.parse(stamp);
    if (!Number.isFinite(at) || at > now + 60_000 || now - at > CHANNEL_ACTIVITY_WINDOW_MS) continue;
    for (const match of textOf(message.content).matchAll(/<channel-notification\b[^>]*?\bsource="([^"]{1,40})"/g)) {
      const channel = channelOf(match[1] ?? "");
      if (channel && (latest[channel] ?? 0) < at) latest[channel] = at;
    }
  }
  return Object.fromEntries(Object.entries(latest).map(([channel, at]) => [channel, new Date(at).toISOString()]));
}
