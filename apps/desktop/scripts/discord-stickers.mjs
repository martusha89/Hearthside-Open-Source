// Exact-contract Letta 0.34.36 addition applied to the validated runtime copy.
//
// A Discord sticker is not an attachment: discord.js keeps it on
// `message.stickers`, and the pinned channel service only ever reads
// `message.content` and `message.attachments`. So a sticker reached the
// companion as nothing at all — a sticker on its own was dropped as an empty
// message, and one sent with text arrived as the text alone.
//
// Each sticker now arrives as a line naming it and, when it is a picture, as an
// image the companion can look at. It goes through the service's own attachment
// download, so the size limit, timeout and failure handling are the ones every
// other Discord image already has.
//
//  - The address is built here from the sticker's numeric id and Discord's two
//    documented sticker hosts. Nothing a sender types chooses where we fetch.
//  - PNG and APNG stickers are served as PNG; GIF stickers as GIF. A Lottie
//    sticker is animation data, not a picture, so it arrives as its name only.
//  - A message carries at most three stickers; so do we.
//  - Any surprise in the sticker data leaves the message exactly as it was.
const header = `function resolveDiscordInboundPayload(message, envelopeText = (message.content ?? "").trim()) {\n`;

const addition = `function resolveDiscordInboundPayload(message, envelopeText = (message.content ?? "").trim()) {
  return hhWithDiscordStickers(message, hhResolveDiscordInboundPayload(message, envelopeText));
}
function hhWithDiscordStickers(message, payload) {
  try {
    const found = [];
    const add = (stickers) => {
      if (!stickers || typeof stickers.values !== "function") return;
      for (const sticker of stickers.values()) found.push(sticker);
    };
    add(message.stickers);
    if (message.reference?.type === DISCORD_FORWARD_REFERENCE_TYPE) add(message.messageSnapshots?.values().next().value?.stickers);
    const lines = [];
    for (const sticker of found.slice(0, 3)) {
      const id = String(sticker?.id ?? "");
      if (!/^\\d{5,25}$/.test(id)) continue;
      const name = String(sticker.name ?? "").replace(/[\\[\\]\\r\\n]/g, " ").replace(/\\s+/g, " ").trim().slice(0, 60) || "unnamed";
      lines.push(\`[Sticker: \${name}]\`);
      const format = Number(sticker.format);
      const key = \`sticker-\${id}\`;
      if (payload.attachments.has(key)) continue;
      if (format === 1 || format === 2) payload.attachments.set(key, { id: key, name: \`\${key}.png\`, contentType: "image/png", size: 0, url: \`https://cdn.discordapp.com/stickers/\${id}.png\` });
      else if (format === 4) payload.attachments.set(key, { id: key, name: \`\${key}.gif\`, contentType: "image/gif", size: 0, url: \`https://media.discordapp.net/stickers/\${id}.gif\` });
    }
    if (lines.length > 0) payload.text = [payload.text, lines.join("\\n")].filter(Boolean).join("\\n\\n");
  } catch {}
  return payload;
}
function hhResolveDiscordInboundPayload(message, envelopeText) {
`;

export function transformDiscordStickers(source) {
  if (source.includes('hhWithDiscordStickers')) throw new Error('Discord stickers contract mismatch: already applied');
  const count = source.split(header).length - 1;
  if (count !== 1) throw new Error(`Discord stickers contract mismatch: expected 1 inbound payload seam, found ${count}`);
  // Both callers must still go through the one function this wraps.
  const callers = source.split('resolveDiscordInboundPayload(message, ').length - 1;
  if (callers !== 3) throw new Error(`Discord stickers contract mismatch: expected 2 inbound payload callers, found ${callers - 1}`);
  return source.replace(header, () => addition);
}
