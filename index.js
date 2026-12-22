"use strict";

//
// LIBRARIES
//

// NPM
const { Client, GatewayIntentBits, escapeMarkdown } = require('discord.js');
const { MongoClient } = require("mongodb");
const { Rcon } = require("rcon-client");
const { Tail } = require('tail');

// Node
const fs = require('fs');
const path = require('path');

//
// Load Settings
//

// The tests load this file with their own settings, and with CONTROL_TEST set so that nothing is started
const settings = require(process.env.CONTROL_SETTINGS ?? "./settings.json");
const luaCommand = 'sc';

//
// CONNECT TO NON-FACTORIO
//

// Connect Mongo
const mongoClient = new MongoClient(settings["database"]["host"]);
const database = mongoClient.db(settings["database"]["database"]);
const playerData = database.collection(settings["database"]["collection"]);

// Connect Discord
const discordClient = new Client({ intents: [ GatewayIntentBits.GuildMessages, GatewayIntentBits.Guilds, GatewayIntentBits.MessageContent ] });

//
// ESCAPE HELPER
//

// From https://github.com/clusterio/clusterio/blob/1090197acc96dac673730a0fcf710c2b50bd3c8e/packages/lib/src/lua_tools.ts#L60
// Quotes are emitted as 3-digit decimal escapes, never as a literal " — the scenario's command
// parser (e.g. /interface) groups "..." itself before Lua runs, which mangles \" into "\ ".
// Always 3 digits so a following digit can't be read as part of the escape.
// Whitespace is escaped too: the same parser splits its input into words and joins them back with
// single spaces, so a literal run of spaces, a tab or a form feed would otherwise not survive /interface.
function escapeString(content) {
    return content
        .replace(/\\/g, "\\\\")
        .replace(/"/g, "\\034")
        .replace(/'/g, "\\039")
        .replace(/\0/g, "\\000")
        .replace(/ /g, "\\032")
        .replace(/\t/g, "\\t")
        .replace(/\v/g, "\\v")
        .replace(/\f/g, "\\f")
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r");
}

// Remove Factorio rich text tags ([color=red], [/font], [gps=1,2], [img=item/iron-plate], ...) so text
// relayed from Discord can't restyle itself or pose as a staff or server message in game.
// Same rule as the scenario's sanitize_chat_string; repeats so nested input can't reassemble a tag.
function stripRichText(text) {
    let previous;
    do {
        previous = text;
        text = text.replace(/\[\/?[\w-]+=[^\]]*\]/g, "").replace(/\[\/?[\w-]+\]/g, "");
    } while (text !== previous);
    return text;
}

// Game text shown in Discord: no markdown, so player chat can't post masked links, spoilers or headings
// Every [ is escaped: escapeMarkdown's maskedLink option only escapes the first [...](...) on a line
function escapeForDiscord(text) {
    return escapeMarkdown(text, { heading: true, bulletedList: true, numberedList: true }).replace(/\[/g, "\\[");
}

// One client per server. rcon-client 5 connects on the first command, reconnects with backoff by
// itself, and queues commands while it does; the heartbeat also notices a dead connection while idle.
const rcons = {};
function createRcon(server) {
    const data = settings["servers"][server];
    const rcon = new Rcon({
        host: data["host"],
        port: Number(data["port"]),
        password: data["password"],
        // Factorio has no command size limit; the 1446-byte default would reject datastore commands
        // carrying player JSON and long Discord messages
        maxCommandBytes: 1024 * 1024,
        timeout: 15_000,
        heartbeat: 60_000,
    });

    rcon.on("connect", () => console.log(`RCon connected for server ${server}`));
    rcon.on("disconnect", error => console.error(`RCon disconnected from server ${server}${error ? `: ${error}` : ""}`));
    rcon.on("reconnecting", ({ attempt, delay, error }) => {
        // Log the first attempt and then every 10th, so a long outage doesn't flood the console
        if (attempt === 1 || attempt % 10 === 0)
            console.error(`RCon reconnecting to server ${server} (attempt ${attempt}, next in ${Math.round(delay / 1000)}s): ${error}`);
    });

    rcons[server] = rcon;
    return rcon;
}

// Send RCon. Reconnecting is handled by the client; a command that was sent is never re-sent.
async function sendRcon(server, command, options) {
    console.log(`Sending command to server ${server}: ${command}`);
    try {
        const response = await rcons[server].send(command, options);
        console.log(`Received response ${response}`);
        return response;
    } catch (error) {
        console.error(`RCon command to ${server} failed (${error?.code ?? "unknown"}${error?.sent ? ", may have run" : ""}): ${error}`);
        throw error;
    }
}

async function main() {
    // Create the datastore position folder now, so a missing or read-only mount shows up at startup
    try {
        fs.mkdirSync(stateDirectory, { recursive: true });
        fs.accessSync(stateDirectory, fs.constants.W_OK);
        console.log(`Datastore positions are kept in ${stateDirectory}`);
    } catch (error) {
        console.error(`Cannot create or write ${stateDirectory} (${error.code ?? error}); datastore lines will be read but their position can't be saved, so a restart may skip or repeat them`);
    }

    // RCon clients: one connect attempt each so a wrong host or password shows up in the startup log.
    // Not awaited: the client reconnects by itself, and nothing below should wait on a game server.
    for (let server in settings["servers"]) {
        console.log("Connecting to server " + server)
        createRcon(server).connect().catch(error =>
            console.error(`Initial RCon connection to ${server} failed, will retry on demand: ${error}`));
    }

    if (!consoleAllowlistSet)
        console.error("consoleAllowedRoles and consoleAllowedUsers are not set: anyone who can post in a console channel can run any command");

    // File watchers start before Discord, so player data keeps flowing when Discord is down
    for (let server in settings["servers"]) {
        // Only scenario servers write a datastore file
        const data = settings["servers"][server];
        if (data["scenario"]) {
            // Trimming renames the files the scenario writes, which needs write access to their folder
            if (DATASTORE_ROTATE_BYTES > 0) {
                const folder = path.dirname(data["datastore"]);
                try {
                    fs.accessSync(folder, fs.constants.W_OK);
                } catch (error) {
                    console.error(`No write access to ${folder} (${error.code ?? error}) for ${server}: datastore.out and moderation.out can't be trimmed and will keep growing`);
                }
            }
            watchDatastore(server, data["datastore"]);
            // The moderation feed goes to the console channel; it is written next to the datastore file unless a path is given
            if (data["consoleChannel"]) {
                const moderationFile = data["moderation"] ?? path.join(path.dirname(data["datastore"]), "moderation.out");
                watchLineFile(server, "moderation", moderationFile, (lines, i) => handleModerationLine(server, lines[i]));
            }
        }
        fileUpdateWatcher(settings["servers"][server]["log"], line => handleConsoleOutputLine(server, line));
    }

    console.log("Setting up Discord event handlers");

    // On Discord Message Sent
    discordClient.on("messageCreate", async message => {
        try {
            await handleDiscordMessage(message);
        } catch (error) {
            console.error(`Failed to handle Discord message ${message.id} in channel ${message.channelId}:`, error);
        }
    });

    // Connect + login to Discord, retrying: a Discord outage or bad token must not stop the datastore
    console.log("Connecting to Discord");
    for (let attempt = 1; ; attempt++) {
        try {
            await discordClient.login(settings["discordToken"]);
            break;
        } catch (error) {
            console.error(`Discord login failed (attempt ${attempt}), retrying in 60s: ${error}`);
            await sleep(60_000);
        }
    }

    console.log("Initialized");
}

const DISCORD_MESSAGE_LIMIT = 2000;
const DISCORD_CHAT_PREFIX = "[color=#7289DA][Discord]";

// Text in a code block that fits one Discord message; a ``` inside can't end the block early
function codeBlock(text) {
    const fence = "```\n", end = "\n```";
    const suffix = "\n…(truncated)";
    text = text.replace(/```/g, "`\u200b``");
    const room = DISCORD_MESSAGE_LIMIT - fence.length - end.length;
    if (text.length > room) text = text.slice(0, room - suffix.length) + suffix;
    return fence + text + end;
}

function truncateForDiscord(text) {
    if (text.length <= DISCORD_MESSAGE_LIMIT) return text;
    const suffix = "\n…(truncated)";
    return text.slice(0, DISCORD_MESSAGE_LIMIT - suffix.length) + suffix;
}

//
// PLAYER STATS
//

// Order and labels as in the scenario's config/statistics.lua display_order and locale/en/data.cfg
const statLabels = [
    ["Playtime", "Playtime"], ["AfkTime", "AFK Time"],
    ["MapsPlayed", "Maps Played"], ["JoinCount", "Join Count"],
    ["ChatMessages", "Messages"], ["CommandsUsed", "Commands"],
    ["RocketsLaunched", "Team Rockets"], ["ResearchCompleted", "Research Completed"],
    ["MachinesBuilt", "Entities Placed"], ["MachinesRemoved", "Entities Removed"],
    ["TilesBuilt", "Tile Placements"], ["TilesRemoved", "Tile Removals"],
    ["TreesDestroyed", "Trees Destroyed"], ["OreMined", "Ore Mined"],
    ["ItemsCrafted", "Crafts Finished"], ["ItemsPickedUp", "Pickups"],
    ["Kills", "Kills"], ["Deaths", "Deaths"],
    ["DamageDealt", "Damage Dealt"], ["DistanceTravelled", "Distance Travelled"],
    ["CapsulesUsed", "Capsules Used"], ["EntityRepaired", "Repair Steps"],
    ["DeconstructionPlannerUsed", "Decon Planner Used"], ["MapTagsMade", "Map Tags Created"],
];
const minuteStats = new Set(["Playtime", "AfkTime"]);

function formatMinutes(minutes) {
    const hours = Math.floor(minutes / 60);
    return hours > 0 ? `${hours}h ${Math.round(minutes % 60)}m` : `${Math.round(minutes)}m`;
}

function formatStat(key, value) {
    if (minuteStats.has(key)) return formatMinutes(value);
    return Math.round(value).toLocaleString("en-US");
}

// Exact name first; Factorio names are case-sensitive, but Discord users rarely type the case right
async function findPlayer(name) {
    return await playerData.findOne({ username: name })
        ?? await playerData.findOne({ username: name }, { collation: { locale: "en", strength: 2 } });
}

// A stat named by key or label, any case, spaces ignored ("kills", "ore mined", "OreMined"), plus short aliases
const statAliases = { time: "Playtime", afk: "AfkTime", maps: "MapsPlayed", joins: "JoinCount", distance: "DistanceTravelled", damage: "DamageDealt",
    // names from before these were relabelled, where the key is not the same
    tilesplaced: "TilesBuilt", machinesrepaired: "EntityRepaired" };
function resolveStat(text) {
    const wanted = text.toLowerCase().replace(/\s+/g, "");
    if (statAliases[wanted]) return statLabels.find(([key]) => key == statAliases[wanted]);
    return statLabels.find(([key, label]) => key.toLowerCase() == wanted || label.toLowerCase().replace(/\s+/g, "") == wanted);
}

const TOP_COUNT = 10;

// ?top [stat]: the players with the highest saved value of a stat (playtime by default)
async function topReply(argument) {
    const stat = resolveStat(argument || "Playtime");
    if (!stat) return `Unknown statistic. Try one of: ${statLabels.map(([, label]) => `\`${label}\``).join(", ")}`;
    const [key, label] = stat;
    const field = `Statistics.${key}`;
    const docs = await playerData.find({ [field]: { $type: "number", $gt: 0 } }, { projection: { username: 1, [field]: 1 } })
        .sort({ [field]: -1 }).limit(TOP_COUNT).toArray();
    if (docs.length === 0) return `Nobody has any saved ${label} yet.`;
    const lines = docs.map((doc, index) => `${String(index + 1).padStart(2)}. ${doc.username}: ${formatStat(key, doc.Statistics[key])}`);
    return `Top ${docs.length} by ${label}:\n${codeBlock(lines.join("\n"))}`;
}

// ?stats <player>, ?playtime <player> and ?top [stat]; returns the reply, or null when the message is none of them
async function statsReply(content) {
    const top = content.match(/^\?top(?:\s+(.+?))?\s*$/i);
    if (top) return topReply(top[1]);

    const match = content.match(/^\?(stats|playtime)(?:\s+(\S+))?\s*$/i);
    if (!match) return null;
    const command = match[1].toLowerCase();
    const name = match[2];
    if (!name) return `Usage: \`?${command} <player>\``;

    const doc = await findPlayer(name);
    const stats = doc?.Statistics;
    const shownName = `**${escapeForDiscord(doc?.username ?? name)}**`;
    if (!doc) return `No saved data for ${shownName}.`;
    if (!stats || typeof stats !== "object") return `${shownName} has no saved statistics (their data saving preference may exclude them).`;
    const number = key => typeof stats[key] === "number" ? stats[key] : 0;

    if (command == "playtime") {
        const played = number("Playtime"), afk = number("AfkTime");
        return `${shownName} has played ${formatMinutes(played)}, of which ${formatMinutes(afk)} AFK (${formatMinutes(Math.max(played - afk, 0))} active), over ${number("MapsPlayed")} map(s).`;
    }
    const lines = statLabels
        .filter(([key]) => typeof stats[key] === "number")
        .map(([key, label]) => `${label}: ${formatStat(key, stats[key])}`);
    if (lines.length === 0) return `${shownName} has no saved statistics yet.`;
    return `Statistics for ${shownName}:\n${codeBlock(lines.join("\n"))}`;
}

// Who may run commands in a console channel: anyone with a role in consoleAllowedRoles or an id in
// consoleAllowedUsers. With neither set, channel permissions are the only gate (warned about at startup).
const consoleAllowedRoles = settings["consoleAllowedRoles"] ?? [];
const consoleAllowedUsers = settings["consoleAllowedUsers"] ?? [];
const consoleAllowlistSet = consoleAllowedRoles.length > 0 || consoleAllowedUsers.length > 0;

function mayUseConsole(message) {
    if (!consoleAllowlistSet) return true;
    if (consoleAllowedUsers.includes(message.author.id)) return true;
    return message.member?.roles.cache.some(role => consoleAllowedRoles.includes(role.id)) ?? false;
}

async function handleDiscordMessage(message) {
    if (message.author.bot) return;

    // ?stats <player> / ?playtime <player> / ?top [stat], from the saved player data
    if (/^\?(stats|playtime|top)\b/i.test(message.content)) {
        let reply;
        try {
            reply = await statsReply(message.content);
        } catch (error) {
            console.error(`Failed to look up stats for "${message.content}":`, error);
            reply = "Could not read the player data right now.";
        }
        if (reply) await message.channel.send({ content: truncateForDiscord(reply), allowedMentions: { parse: [] } });
        return;
    }

    // Check if this is ?online
    if (message.content == "?online") {
        const sections = [];

        for (let server in settings["servers"]) {
            try {
                // Short timeout: a down server shouldn't hold up the reply for the others
                const players = (await sendRcon(server, "/players o", { timeout: 5_000 })).trim().split("\n").slice(1).map(it => it.trim().split(" ")[0]).filter(Boolean);
                let section = `There are currently ${players.length} player(s) online on ${server}`;
                if (players.length > 0) section += ` with the names:\n` + players.map(it => `- \`${it}\``).join("\n");
                sections.push(section);
            } catch (error) {
                console.error(`Failed to query players on ${server}: ${error}`);
                sections.push(`Could not reach ${server}.`);
            }
        }

        await message.channel.send({ content: truncateForDiscord(sections.join("\n\n")), allowedMentions: { parse: [] } });
        return;
    }

    // Find if this is one we care about
    for (let server in settings["servers"]) {
        const data = settings["servers"][server];
        const displayName = message.member?.displayName ?? message.author.displayName;

        if (data["chatChannel"] == message.channelId) {
            console.log(`Handling chat message by ${message.author.displayName} (${message.author.id}) for server ${server}: ${message.content}`);

            const attachments = [...message.attachments.values()];
            if (!message.content && attachments.length === 0) return; // e.g. sticker-only; nothing to relay

            // Send Message: mentions and custom emoji as readable text, and no Factorio rich text
            const gameName = stripRichText(displayName);
            let gameText = stripRichText(message.cleanContent);
            if (attachments.length > 0) {
                const note = `[${attachments.length} attachment(s) on Discord]`;
                gameText = gameText ? `${gameText} ${note}` : note;
            }
            let command;
            if (data["scenario"]) {
                // Scenario servers: print via Lua (escaped, since it's inside a Lua string)
                command = `/${luaCommand} game.print('[color=#7289DA][Discord] ${ escapeString(gameName) }: ${ escapeString(gameText) }[/color]')`;
            } else {
                // Vanilla servers: plain RCON text is sent as server chat, so no /sc (which would disable achievements).
                // Not Lua, so no Lua escaping; flatten newlines since one RCON packet = one chat line.
                // Always starts with "[color", so user text can never turn this into a /command.
                const flat = s => s.replace(/[\r\n]+/g, " ");
                command = `${ DISCORD_CHAT_PREFIX } ${ flat(gameName) }: ${ flat(gameText) }[/color]`;
            }
            try {
                await sendRcon(server, command);
            } catch (error) {
                // Keep the message and mark it, so the sender knows the game never got it
                console.error(`Chat message ${message.id} did not reach ${server}: ${error}`);
                await message.react("❌").catch(reactError => console.error(`Could not react to ${message.id}: ${reactError}`));
                return;
            }

            // Re-post including attachments; only delete the original once the re-post succeeded,
            // so nothing is lost if the upload fails (e.g. file too large for the bot)
            await message.channel.send({
                content: truncateForDiscord(`:speech_balloon: | ${ displayName }: ${ message.content }`),
                files: attachments.map(a => ({ attachment: a.url, name: a.name })),
                allowedMentions: { parse: [] },
            });
            await message.delete();

            return;
        } else if (data["consoleChannel"] == message.channelId) {
            console.log(`Handling console message by ${message.author.displayName} (${message.author.id}) for server ${server}: ${message.content}`);
            if (!message.content) return;
            if (!mayUseConsole(message)) {
                console.error(`Refused console command from ${message.author.displayName} (${message.author.id}), not in the console allowlist: ${message.content}`);
                await message.react("⛔").catch(error => console.error(`Could not react to ${message.id}: ${error}`));
                return;
            }

            // Run Command
            console.log(`Running command: ${message.content}`);
            await message.channel.send({ content: truncateForDiscord(`:speech_balloon: | ${ displayName }: ${ message.content }`), allowedMentions: { parse: [] } });
            await message.delete();

            // Show what the server answered, in a code block cut to Discord's limit
            let reply;
            try {
                const response = (await sendRcon(server, message.content)).trim();
                reply = response ? codeBlock(response) : ":white_check_mark: | (no output)";
            } catch (error) {
                reply = `:x: | The command could not be sent: ${escapeForDiscord(String(error?.message ?? error))}`;
            }
            await message.channel.send({ content: reply, allowedMentions: { parse: [] } });
            return;
        }
    }
}

// A datastore line that can never succeed (bad format, bad JSON): logged and skipped, not retried
class MalformedLineError extends Error {}

// The scenario answered an ingest command with something else than success, so nothing was loaded
class RefusedAnswerError extends Error {}

// What every scenario command that worked ends its reply with (command-ran in the scenario's locale/en/expcore.cfg)
const COMMAND_SUCCESS = "Command Complete";

// Handle a line from server
// Line is "save PlayerData name <json>" or "request PlayerData name <tag>?"; the tag (missing from older
// scenarios) goes back with the answer, so the scenario can tell which of its requests it belongs to
async function handleDatastoreLine(server, line) {
    const [ operation, category, name, ...jsonParts ] = line.split(" ");

    if (category != "PlayerData") throw new MalformedLineError("Invalid Category");
    if (operation != "save" && operation != "request") throw new MalformedLineError("Invalid Operation");
    if (!name) throw new MalformedLineError("Missing player name");

    if (operation == "request") {
        const tag = jsonParts[0];
        // A save another server has written but that is not in the database yet is newer than the database
        let data = await findPendingSave(server, name) ?? await playerData.findOne({ username: name });
        if (data) {
            console.log(`Found data for player ${name}`);
            delete data.username;
            delete data._id;
            delete data.valid; // the scenario's own load state, which older versions could save by mistake
        } else {
            console.log(`No data found for player ${name} on ${server}`);
            data = {"valid": true};
        }

        const reply = await sendRcon(server, `/interface Datastore.ingest('request', 'PlayerData', '${ escapeString(name) }', '${ escapeString(JSON.stringify(data)) }'${ tag ? `, '${ escapeString(tag) }'` : "" })`);
        if (!String(reply).includes(COMMAND_SUCCESS)) throw new RefusedAnswerError(`the scenario refused the answer: ${String(reply).trim() || "empty reply"}`);
    } else if (operation == "save") {
        let data;
        try {
            data = JSON.parse(jsonParts.join(" "));
        } catch (error) {
            throw new MalformedLineError(`Invalid JSON: ${error.message}`);
        }
        if (typeof data !== "object" || data === null || Array.isArray(data)) throw new MalformedLineError("Saved data is not an object");
        data["username"] = name;
        delete data.valid;

        console.log(`Saving data for player ${name}, ${jsonParts.join(" ")}`);
        await playerData.replaceOne({ username: name }, data, { upsert: true });
    }
}

//
// DATASTORE FILE
//

// The datastore file is read by position rather than tailed, and the position is kept on disk, so lines
// written while the bot was down or restarting are read when it comes back instead of being lost.
// Lines are handled one at a time in file order, so a player's save always lands before their next load.
const DATASTORE_POLL_MS = 1000;
const DATASTORE_RETRY_MS = 5000;
const stateDirectory = settings["stateDirectory"] ?? path.join(__dirname, "state");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// One position file per server and kind of file read, e.g. "FJFF_All_Welcome.datastore.json"
function positionFile(key) {
    return path.join(stateDirectory, `${key.replace(/[^\w.-]+/g, "_")}.json`);
}

function loadPosition(key) {
    try {
        const position = JSON.parse(fs.readFileSync(positionFile(key), "utf8"));
        if (Number.isInteger(position.offset) && position.offset >= 0) return position;
    } catch (_) {}
    return null;
}

// Written to a temporary file and renamed, so a crash mid-write can't leave a corrupt position
function savePosition(key, position) {
    fs.mkdirSync(stateDirectory, { recursive: true });
    const file = positionFile(key);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(position));
    fs.renameSync(`${file}.tmp`, file);
}

// A request is stale if the same batch also holds a later line for that player. After a save they have already
// left, and answering would load old data into a player who is no longer there; a later request is a repeat, or
// from a later session, and is the one to answer
function isStaleRequest(lines, index) {
    const [ operation, category, name ] = lines[index].split(" ");
    if (operation != "request") return false;
    for (let i = index + 1; i < lines.length; i++) {
        const [ laterOperation, laterCategory, laterName ] = lines[i].split(" ");
        if ((laterOperation == "save" || laterOperation == "request") && laterCategory == category && laterName == name) return true;
    }
    return false;
}

// Saves are retried until they reach the database (holding back the lines after them, to keep the order).
// Requests are retried for a while: current scenarios ask again by themselves, but older worlds ask only once
// and drop the player's whole session without an answer. One that may have reached the game is not repeated,
// since older scenarios load a second answer over the running session.
const REQUEST_ATTEMPTS = 6;
async function handleDatastoreLineWithRetry(server, line) {
    for (let attempt = 1; ; attempt++) {
        try {
            await handleDatastoreLine(server, line);
            return;
        } catch (error) {
            if (error instanceof MalformedLineError) {
                console.error(`Skipping malformed datastore line from ${server} (${error.message}): ${line}`);
                return;
            }
            const isRequest = !line.startsWith("save ");
            if (isRequest && (error instanceof RefusedAnswerError || error?.sent || attempt >= REQUEST_ATTEMPTS)) {
                console.error(`Failed to handle datastore line from ${server}, not retrying: ${line}\n`, error);
                return;
            }
            if (attempt === 1 || attempt % 12 === 0)
                console.error(`Failed to handle datastore line from ${server} (attempt ${attempt}), retrying every ${DATASTORE_RETRY_MS / 1000}s: ${line}\n`, error);
            await sleep(DATASTORE_RETRY_MS);
        }
    }
}

// Every datastore reader by server: its file, and a function for its current position (null before the first read)
const datastoreReaders = new Map();

// The servers' files are read independently, so a player who moves from one server to another can be requested by
// the second before the save from the first was handled (its reader is asleep, busy or retrying). Look for such a
// save in what the other readers have yet to handle; returns its data, or null.
async function findPendingSave(server, name) {
    const prefix = `save PlayerData ${name} `;
    let pending = null;
    for (const [other, reader] of datastoreReaders) {
        const position = reader.position();
        if (other === server || !position) continue;
        // the same order as they are read in: what is left of a rotated file, then the current one
        const files = [[`${reader.filename}.old`, position.old], [reader.filename, position]];
        for (const [file, progress] of files) {
            if (!progress) continue;
            let content;
            try {
                content = await fs.promises.readFile(file);
                const { ino } = await fs.promises.stat(file);
                // another file than the position is for: all of it is still unread
                content = content.subarray(ino === progress.inode ? progress.offset : 0);
            } catch (error) {
                if (error.code !== "ENOENT") console.error(`Could not look for unhandled saves in ${file}: ${error}`);
                continue;
            }
            for (const line of content.subarray(0, content.lastIndexOf(0x0a) + 1).toString("utf8").split("\n")) {
                if (!line.startsWith(prefix)) continue;
                try {
                    pending = JSON.parse(line.slice(prefix.length));
                    console.log(`Using a save for ${name} from ${other} that is not in the database yet`);
                } catch (_) {} // reported when its own reader gets to it
            }
        }
    }
    return pending;
}

// Read the complete lines of file from progress.offset onwards and pass each to handleLine(lines, index),
// saving the position after each line. A partial last line is left for the next read, once its newline is written.
async function readLines(key, file, progress, position, handleLine) {
    const stat = await fs.promises.stat(file);
    if (stat.size <= progress.offset) return stat;

    const length = stat.size - progress.offset;
    const buffer = Buffer.alloc(length);
    const handle = await fs.promises.open(file, "r");
    let bytesRead;
    try {
        ({ bytesRead } = await handle.read(buffer, 0, length, progress.offset));
    } finally {
        await handle.close();
    }

    const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (end < 0) return stat;
    const rawLines = buffer.subarray(0, end).toString("utf8").split("\n");
    const lines = rawLines.map(line => line.replace(/\r$/, ""));
    for (let i = 0; i < lines.length; i++) {
        if (lines[i]) await handleLine(lines, i);
        progress.offset += Buffer.byteLength(rawLines[i]) + 1;
        savePosition(key, position);
    }
    return stat;
}

// Trimming: once everything is read and the file is over datastoreRotateBytes (default 1 MiB, 0 turns it
// off), it is renamed to <file>.old and the scenario's next write creates a new file. The .old file keeps
// being read, before the new one so the order holds, and is deleted only after the new file exists and
// the old one has been read to the end for DATASTORE_ROTATE_SETTLE_MS. Should the game ever keep writing
// to the renamed file, no new file appears and the .old file is simply read on and never deleted.
const DATASTORE_ROTATE_BYTES = settings["datastoreRotateBytes"] ?? 1024 * 1024;
const DATASTORE_ROTATE_SETTLE_MS = 10_000;

// Read filename (written by the scenario) as described above, passing each line to handleLine(lines, index).
// kind names the file in logs and in the position file.
async function watchLineFile(server, kind, filename, handleLine) {
    console.log(`Starting ${kind} reader for ${server}: ${filename}`);
    const key = `${server}.${kind}`;
    const oldFilename = `${filename}.old`;
    let position = loadPosition(key);
    if (kind === "datastore") datastoreReaders.set(server, { filename, position: () => position });
    let missingLogged = false;

    // A crash between the rename and saving the position leaves the .old file untracked: adopt it
    if (position && !position.old) {
        try {
            const oldStat = fs.statSync(oldFilename);
            if (oldStat.ino === position.inode) {
                position.old = { inode: position.inode, offset: position.offset };
                position.inode = null;
                position.offset = 0;
                savePosition(key, position);
            }
        } catch (_) {}
    }
    let rotationDisabled = DATASTORE_ROTATE_BYTES <= 0;

    for (;;) {
        try {
            // Finish a file that was rotated out first
            if (position?.old) {
                const old = position.old;
                let oldStat;
                try {
                    oldStat = await fs.promises.stat(oldFilename);
                } catch (error) {
                    if (error.code !== "ENOENT") throw error;
                }
                if (!oldStat || oldStat.ino !== old.inode) {
                    // gone (or replaced by something else): nothing left to read from it
                    delete position.old;
                    savePosition(key, position);
                } else {
                    oldStat = await readLines(key, oldFilename, old, position, handleLine);
                    const newExists = fs.existsSync(filename);
                    if (newExists && !old.newSeenAt) {
                        old.newSeenAt = Date.now();
                        savePosition(key, position);
                    }
                    if (newExists && old.offset >= oldStat.size && Date.now() - old.newSeenAt >= DATASTORE_ROTATE_SETTLE_MS) {
                        await fs.promises.unlink(oldFilename);
                        delete position.old;
                        savePosition(key, position);
                        console.log(`Trimmed the ${kind} file for ${server}`);
                    }
                }
            }

            let stat;
            try {
                stat = await fs.promises.stat(filename);
            } catch (error) {
                // expected after a rotation, until the scenario writes its next line
                if (error.code === "ENOENT" && position?.old) {
                    await sleep(DATASTORE_POLL_MS);
                    continue;
                }
                throw error;
            }
            missingLogged = false;

            if (!position) {
                // First run for this server: skip the existing history rather than replaying all of it
                position = { inode: stat.ino, offset: stat.size };
                savePosition(key, position);
                if (stat.size > 0) {
                    console.error(`No saved ${kind} position for ${server} in ${stateDirectory}: skipping the ${stat.size} bytes already in ${filename}. ` +
                        "This is normal the first time the bot runs for a server. Otherwise the position was lost (was the folder replaced by a deploy, " +
                        "or the server renamed?) and lines written while the bot was down, such as player saves, are not handled");
                }
            } else if (position.inode !== stat.ino || stat.size < position.offset) {
                // A new file (after a rotation), or the file was replaced or truncated: everything in it is new
                if (position.inode !== null) console.log(`${kind} file for ${server} was replaced or truncated, reading it from the start`);
                position.inode = stat.ino;
                position.offset = 0;
                savePosition(key, position);
            }

            stat = await readLines(key, filename, position, position, handleLine);

            // Rotate once caught up with a large file (and not still finishing an earlier rotation)
            if (!rotationDisabled && !position.old && position.offset === stat.size && stat.size >= DATASTORE_ROTATE_BYTES) {
                try {
                    await fs.promises.rename(filename, oldFilename);
                    position.old = { inode: stat.ino, offset: position.offset };
                    position.inode = null;
                    position.offset = 0;
                    savePosition(key, position);
                    console.log(`Rotating the ${kind} file for ${server} (${stat.size} bytes)`);
                } catch (error) {
                    rotationDisabled = true;
                    console.error(`Cannot rename ${filename} to trim it (${error.code ?? error}); it will keep growing`);
                }
            }
        } catch (error) {
            if (error.code === "ENOENT") {
                if (!missingLogged) console.error(`${kind} file for ${server} not found (${filename}), waiting for it`);
                missingLogged = true;
            } else {
                console.error(`${kind} reader for ${server} failed, retrying:`, error);
            }
        }
        await sleep(DATASTORE_POLL_MS);
    }
}

async function watchDatastore(server, filename) {
    return watchLineFile(server, "datastore", filename, async (lines, i) => {
        console.log(`Handling datastore line from ${server}: ${lines[i]}`);
        if (isStaleRequest(lines, i)) console.log(`Skipping stale request, the player has since left or asked again: ${lines[i]}`);
        else await handleDatastoreLineWithRetry(server, lines[i]);
    });
}

//
// MODERATION FEED
//

// The scenario appends one JSON object per line to ext/moderation.out: {event, player, by, reason?, tick},
// or {event: "script_error", where, message, tick?} for an error in the scenario's own code
const MODERATION_RETRY_MS = 30_000;
const automaticActors = {
    "<reports>": "the report threshold",
    "<protection>": "entity protection",
    "<Server>": "the server console",
};

function formatModerationEvent(server, entry) {
    const name = text => `**${escapeForDiscord(String(text ?? "?"))}**`;
    const by = automaticActors[entry.by] ?? name(entry.by);
    const reason = entry.reason ? `: ${escapeForDiscord(String(entry.reason))}` : "";
    // with several servers the channel may be shared, so say which one
    const where = Object.keys(settings["servers"]).length > 1 ? ` (${escapeForDiscord(server)})` : "";
    switch (entry.event) {
        case "report": return `:triangular_flag_on_post: | ${name(entry.player)} was reported by ${by}${reason}${where}`;
        case "jail": return `:lock: | ${name(entry.player)} was jailed by ${by}${reason}${where}`;
        case "unjail": return `:unlock: | ${name(entry.player)} was unjailed by ${by}${reason}${where}`;
        case "script_error": return `:warning: | Script error in ${escapeForDiscord(String(entry.where ?? "?"))}${where}: ${escapeForDiscord(String(entry.message ?? "?"))}`;
        default: return null;
    }
}

// Posts are retried until Discord takes them, holding back the lines after them so the order holds
async function handleModerationLine(server, line) {
    let entry;
    try {
        entry = JSON.parse(line);
    } catch (error) {
        console.error(`Skipping malformed moderation line from ${server}: ${line}`);
        return;
    }
    const content = formatModerationEvent(server, entry);
    if (!content) {
        console.error(`Skipping unknown moderation event from ${server}: ${line}`);
        return;
    }
    for (let attempt = 1; ; attempt++) {
        try {
            const channel = await discordClient.channels.fetch(settings["servers"][server]["consoleChannel"]);
            await channel.send({ content: truncateForDiscord(content), allowedMentions: { parse: [] } });
            return;
        } catch (error) {
            if (attempt === 1 || attempt % 10 === 0)
                console.error(`Could not post a moderation event for ${server} (attempt ${attempt}), retrying every ${MODERATION_RETRY_MS / 1000}s: ${error}`);
            await sleep(MODERATION_RETRY_MS);
        }
    }
}

const prefixes = {
    "[JOIN]": "green_circle",
    "[LEAVE]": "red_circle",
    "[CHAT]": "speech_left"
}

// Kicks and bans (including the scenario's AFK kick) are logged only as [KICK]/[BAN], with no [LEAVE] line,
// so the chat channel never saw those players go. Post them to chat too; the console channel keeps its copy.
const alsoToChat = {
    "[KICK]": "boot",
    "[BAN]": "hammer"
}

// Watch output log
const exp = /^\[\w+\]$/;
async function handleConsoleOutputLine(server, line) {
    let parts = line.split(" ", 3);
    if (parts.length < 3) return;
    let content = line.replace(parts.join(" "), " ").trim();

    // On vanilla servers our relayed Discord chat shows up in the log as server chat; don't echo it back
    if (!settings["servers"][server]["scenario"] && content.startsWith(`<server>: ${DISCORD_CHAT_PREFIX}`)) return;
    
    // Player-written text: no markdown, and short enough for Discord (a longer post is rejected outright)
    content = escapeForDiscord(content);

    if (parts[2] in prefixes) {
        let message = truncateForDiscord(`:${prefixes[parts[2]]}: | ${content}`);

        let channel = await discordClient.channels.fetch(settings["servers"][server]["chatChannel"]);
        await channel.send({ content: message, allowedMentions: { parse: [] } });
    } else if (exp.test(parts[2])) {
        let message = truncateForDiscord(`${parts[2]} | ${content}`);

        let channel = await discordClient.channels.fetch(settings["servers"][server]["consoleChannel"]);
        await channel.send({ content: message, allowedMentions: { parse: [] } });

        if (parts[2] in alsoToChat) {
            // "<script>" is how Factorio names a kick made by the scenario (e.g. the AFK kick)
            let chatMessage = truncateForDiscord(`:${alsoToChat[parts[2]]}: | ${content.replace("by <script>", "by the server")}`);

            let chatChannel = await discordClient.channels.fetch(settings["servers"][server]["chatChannel"]);
            await chatChannel.send({ content: chatMessage, allowedMentions: { parse: [] } });
        }
    }
}

// Watch a filename, and handle any new lines.
// Never throws: if the file is missing or the watcher fails, it retries after a delay.
const WATCHER_RETRY_MS = 10000;
function fileUpdateWatcher(filename, handler) {
    console.log(`Starting file watching for ${filename}`);

    let tail;
    try {
        // useWatchFile polls instead of using fs.watch, which often misses changes on Docker bind mounts
        tail = new Tail(filename, { useWatchFile: true, fsWatchOptions: { interval: 1000 } });
    } catch (error) {
        console.error(`Could not watch ${filename} (${error}), retrying in ${WATCHER_RETRY_MS / 1000}s...`);
        setTimeout(() => fileUpdateWatcher(filename, handler), WATCHER_RETRY_MS);
        return;
    }

    let restarting = false;
    tail.on("error", (error) => {
        if (restarting) return;
        restarting = true;
        console.error(`Tail on file ${filename} failed with error ${error}, restarting in ${WATCHER_RETRY_MS / 1000}s...`);
        try { tail.unwatch(); } catch (_) {}
        setTimeout(() => fileUpdateWatcher(filename, handler), WATCHER_RETRY_MS);
    });

    tail.on("line", (line) => {
        console.log(`Handling line from file ${filename}: ${line}`);
        Promise.resolve()
            .then(() => handler(line))
            .catch(error => console.error(`Failed to handle line from ${filename}: ${line}\n`, error));
    });
}

if (process.env.CONTROL_TEST) {
    module.exports = {
        rcons, playerData, escapeString, statLabels, formatModerationEvent,
        datastoreReaders, handleDatastoreLine, handleDatastoreLineWithRetry, isStaleRequest, watchDatastore,
    };
} else {
    // Last-resort safety net: log instead of letting Node exit on a stray rejection
    process.on("unhandledRejection", error => console.error("Unhandled promise rejection:", error));

    main().catch(error => {
        console.error("Fatal error during startup:", error);
        process.exit(1);
    });
}
