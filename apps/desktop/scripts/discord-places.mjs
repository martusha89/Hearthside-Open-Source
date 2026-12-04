// Exact-contract Letta 0.34.36 addition applied to the validated runtime copy.
//
// A Discord bot had one permission mode for everywhere it is: the connector
// keeps `default_permission_mode` on the account and sends it with every
// message. So a companion could not work freely in a person's private server
// and ask first in a public one without a second bot (asked for 3 Dec).
//
// The account now also carries `hearthside_places`: a mode per server and per
// channel. It is stored in the connector's own account record, beside the
// mode it refines, and read by the connector when a message arrives — there is
// no second copy for it to drift from. The most specific setting wins: the
// channel or thread the message is in, then its parent channel, then the
// server; with none of those, the bot's own mode, exactly as before.
//
//  - Applied only where the connector already states a mode: a message in a
//    server channel. Direct messages are not in a server and keep the bot's mode.
//  - The mode belongs to the chat the message goes to. Where several servers
//    share one chat, each reply runs at the mode of the message that started it.
//  - Anything malformed is ignored as a whole, so a bad value can only ever
//    mean "the bot's own mode", never a wider one.
//  - The two helper functions sit inside handleInboundMessage, the one function
//    that uses them.
//  - Threaded through the same eight places as `hearthside_companion_policy`,
//    which this copy already adds; the seams are that patch's own lines.
const MODES = '["standard", "acceptEdits", "unrestricted"]';

const helpers = `function hhValidPlaces(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value) || value.version !== 1) return false;
  if (Object.keys(value).some((key2) => !["version", "servers", "channels"].includes(key2))) return false;
  let count = 0;
  for (const group2 of [value.servers, value.channels]) {
    if (group2 === undefined) continue;
    if (group2 === null || typeof group2 !== "object" || Array.isArray(group2)) return false;
    for (const [id2, entry] of Object.entries(group2)) {
      if (++count > 500 || !/^[1-9]\\d{4,24}$/.test(id2)) return false;
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
      if (Object.keys(entry).some((key2) => key2 !== "mode")) return false;
      if (entry.mode !== undefined && !${MODES}.includes(entry.mode)) return false;
    }
  }
  return true;
}
function hhDiscordPlaceMode(config, msg) {
  try {
    const places = config?.hearthsidePlaces;
    if (!hhValidPlaces(places)) return undefined;
    const raw = msg?.raw;
    const ids = [msg?.chatId, msg?.threadId, raw?.channelId, msg?.parentChannelId, raw?.channel?.parentId];
    for (const id2 of ids) {
      const mode = typeof id2 === "string" ? places.channels?.[id2]?.mode : undefined;
      if (mode) return mode;
    }
    const server = typeof raw?.guildId === "string" ? raw.guildId : typeof raw?.guild?.id === "string" ? raw.guild.id : null;
    return server ? places.servers?.[server]?.mode ?? undefined : undefined;
  } catch {
    return undefined;
  }
}
`;

export function transformDiscordPlaces(source) {
  if (source.includes('hhDiscordPlaceMode')) throw new Error('Discord places contract mismatch: already applied');
  let text = source;
  const replace = (name, from, to, expected = 1) => {
    const count = text.split(from).length - 1;
    if (count !== expected) throw new Error(`Discord places contract mismatch: expected ${expected} ${name}, found ${count}`);
    text = text.split(from).join(to);
  };
  // 1. The mode a server-channel message is delivered at.
  replace('Discord delivery', `        turnSources: [
          buildChannelTurnSource(discordResult.route, preparedMessage2)
        ],
        defaultPermissionMode: config.defaultPermissionMode
      });`, `        turnSources: [
          buildChannelTurnSource(discordResult.route, preparedMessage2)
        ],
        defaultPermissionMode: hhDiscordPlaceMode(config, msg) ?? config.defaultPermissionMode
      });`);
  // 2-8. Carry the setting wherever the account's other Hearthside setting is carried.
  replace('account clone', `  if (isDiscordChannelAccount(account) && account.hearthsideCompanionPolicy) cloned.hearthsideCompanionPolicy = { ...account.hearthsideCompanionPolicy };\n`,
    `  if (isDiscordChannelAccount(account) && account.hearthsideCompanionPolicy) cloned.hearthsideCompanionPolicy = { ...account.hearthsideCompanionPolicy };\n  if (isDiscordChannelAccount(account) && account.hearthsidePlaces) cloned.hearthsidePlaces = JSON.parse(JSON.stringify(account.hearthsidePlaces));\n`);
  replace('key map', `    hearthside_companion_policy: "hearthsideCompanionPolicy",\n`, `    hearthside_companion_policy: "hearthsideCompanionPolicy",\n    hearthside_places: "hearthsidePlaces",\n`);
  replace('allowed config key', `    "hearthside_companion_policy"\n  ]);`, `    "hearthside_companion_policy",\n    "hearthside_places"\n  ]);`);
  // Self-contained on purpose: this adapter is also loaded on its own, away
  // from the helpers. It only keeps junk out of the record; the full check is
  // made where the value is used (hhDiscordPlaceMode), and that fails closed.
  replace('config to account', `        hearthsideCompanionPolicy: config.hearthside_companion_policy\n      };`,
    `        hearthsideCompanionPolicy: config.hearthside_companion_policy,\n        hearthsidePlaces: config.hearthside_places !== null && typeof config.hearthside_places === "object" && !Array.isArray(config.hearthside_places) && config.hearthside_places.version === 1 ? JSON.parse(JSON.stringify(config.hearthside_places)) : undefined\n      };`);
  replace('account to config', `        hearthside_companion_policy: account.hearthsideCompanionPolicy\n      };`,
    `        hearthside_companion_policy: account.hearthsideCompanionPolicy,\n        hearthside_places: account.hearthsidePlaces\n      };`, 2);
  replace('account create', `      hearthsideCompanionPolicy: normalizedPatch.hearthsideCompanionPolicy,\n`,
    `      hearthsideCompanionPolicy: normalizedPatch.hearthsideCompanionPolicy,\n      hearthsidePlaces: normalizedPatch.hearthsidePlaces,\n`);
  replace('account update', `      hearthsideCompanionPolicy: normalizedPatch.hearthsideCompanionPolicy ?? existing.hearthsideCompanionPolicy,\n`,
    `      hearthsideCompanionPolicy: normalizedPatch.hearthsideCompanionPolicy ?? existing.hearthsideCompanionPolicy,\n      hearthsidePlaces: normalizedPatch.hearthsidePlaces ?? existing.hearthsidePlaces,\n`);
  // The helpers live inside the one function that uses them, so that function
  // stays whole wherever it is loaded from.
  replace('delivery function', `  async function handleInboundMessage(msg) {
`, `  async function handleInboundMessage(msg) {
${helpers}/* hearthside-places-end */
`);
  return text;
}
