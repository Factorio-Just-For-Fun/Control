"use strict";

//
// LIBRARIES
//

// NPM
const { Client, GatewayIntentBits } = require('discord.js');
const { MongoClient } = require("mongodb");
const { Rcon } = require("rcon-client");
const { Tail } = require('tail');

//
// Load Settings
//

const settings = require("./settings.json");
const { json } = require('stream/consumers');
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
function escapeString(content) {
    return content
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/'/g, "\\'")
        .replace(/\0/g, "\\0")
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r");
}

const RECONNECT_COOLDOWN_MS = 5000;

const rcons = {};              // server -> connected Rcon instance
const pendingConnects = {};    // server -> in-flight connect promise (dedupes concurrent reconnects)
const lastConnectFailure = {}; // server -> timestamp of last failed connect (simple backoff)

// Tear down an old Rcon instance so its socket and listeners don't leak
function disposeRcon(server) {
    const old = rcons[server];
    if (!old) return;
    delete rcons[server];
    old.removeAllListeners();
    old.on("error", () => {}); // swallow late errors from the dying socket
    old.end().catch(() => {});
}

async function createRcon(server) {
    if (pendingConnects[server]) return pendingConnects[server];

    const sinceFailure = Date.now() - (lastConnectFailure[server] ?? 0);
    if (sinceFailure < RECONNECT_COOLDOWN_MS) {
        throw new Error(`RCon for server ${server} is unavailable, retrying in ${Math.ceil((RECONNECT_COOLDOWN_MS - sinceFailure) / 1000)}s`);
    }

    pendingConnects[server] = (async () => {
        disposeRcon(server);

        const data = settings["servers"][server];
        const rcon = new Rcon({"host": data["host"], "port": data["port"], "password": data["password"]});

        rcon.on("connect", () => console.log(`RCon connected for server ${server}`));
        rcon.on("authenticated", () => console.log(`RCon authenticated for server ${server}`));
        rcon.on("end", () => console.error(`RCon closed for server ${server}`));
        rcon.on("error", error => console.error(`RCon errored for server ${server}\n${error}`));

        try {
            await rcon.connect();
        } catch (error) {
            lastConnectFailure[server] = Date.now();
            rcon.removeAllListeners();
            rcon.on("error", () => {});
            throw error;
        }

        delete lastConnectFailure[server];
        rcons[server] = rcon;
        return rcon;
    })();

    try {
        return await pendingConnects[server];
    } finally {
        delete pendingConnects[server];
    }
}

// Send RCon - if not connected, reconnect
async function sendRcon(server, command) {
    console.log(`Sending command to server ${server}: ${command}`);

    let rcon = rcons[server];
    if (!rcon || !rcon.authenticated) {
        console.error(`RCon not connected to ${server}, connecting...`);
        rcon = await createRcon(server);
    }

    try {
        const response = await rcon.send(command);
        console.log(`Received response ${response}`);
        return response;
    } catch (error) {
        console.error(`Received error ${error}`);
        if (error?.message !== "Not connected") throw error;

        console.error(`RCon disconnected from ${server}, retrying...`);
        const response = await (await createRcon(server)).send(command);
        console.log(`Received response ${response}`);
        return response;
    }
}

async function main() {
    // Connect + login to Discord
    console.log("Connecting to Discord");
    await discordClient.login(settings["discordToken"]);

    // Connect RCon, file watcher
    for (let server in settings["servers"]) {
        console.log("Connecting to server " + server)
        try {
            await createRcon(server);
        } catch (error) {
            // Don't crash if a game server is down at startup; sendRcon reconnects on demand
            console.error(`Initial RCon connection to ${server} failed, will retry on demand: ${error}`);
        }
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

    // Create File Watchers
    for (let server in settings["servers"]) {    
        // Create Datastore Watcher
        // Only scenario servers write a datastore file
        if (settings["servers"][server]["scenario"])
            fileUpdateWatcher(settings["servers"][server]["datastore"], line => handleDatastoreLine(server, line));
        fileUpdateWatcher(settings["servers"][server]["log"], line => handleConsoleOutputLine(server, line));
    }

    console.log("Initialized");
}

const DISCORD_MESSAGE_LIMIT = 2000;
const DISCORD_CHAT_PREFIX = "[color=#7289DA][Discord]";

function truncateForDiscord(text) {
    if (text.length <= DISCORD_MESSAGE_LIMIT) return text;
    const suffix = "\n…(truncated)";
    return text.slice(0, DISCORD_MESSAGE_LIMIT - suffix.length) + suffix;
}

async function handleDiscordMessage(message) {
    if (message.author.bot) return;

    // Check if this is ?online
    if (message.content == "?online") {
        const sections = [];

        for (let server in settings["servers"]) {
            try {
                const players = (await sendRcon(server, "/players o")).trim().split("\n").slice(1).map(it => it.trim().split(" ")[0]).filter(Boolean);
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

            // Send Message
            let gameText = message.content;
            if (attachments.length > 0) {
                const note = `[${attachments.length} attachment(s) on Discord]`;
                gameText = gameText ? `${gameText} ${note}` : note;
            }
            let command;
            if (data["scenario"]) {
                // Scenario servers: print via Lua (escaped, since it's inside a Lua string)
                command = `/${luaCommand} game.print('[color=#7289DA][Discord] ${ escapeString(displayName) }: ${ escapeString(gameText) }[/color]')`;
            } else {
                // Vanilla servers: plain RCON text is sent as server chat, so no /sc (which would disable achievements).
                // Not Lua, so no Lua escaping; flatten newlines since one RCON packet = one chat line.
                // Always starts with "[color", so user text can never turn this into a /command.
                const flat = s => s.replace(/[\r\n]+/g, " ");
                command = `${ DISCORD_CHAT_PREFIX } ${ flat(displayName) }: ${ flat(gameText) }[/color]`;
            }
            await sendRcon(server, command);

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

            // Run Command
            console.log(`Running command: ${message.content}`);
            await message.channel.send({ content: truncateForDiscord(`:speech_balloon: | ${ displayName }: ${ message.content }`), allowedMentions: { parse: [] } });
            await message.delete();

            await sendRcon(server, message.content);
            return;
        }
    }
}

// Handle a line from server
// Line is "save/request PlayerData name <raw>?"
async function handleDatastoreLine(server, line) {
    const [ operation, category, name, ...jsonParts ] = line.split(" ");

    if (category != "PlayerData") throw "Invalid Category";
    if (operation != "save" && operation != "request") throw "Invalid Operation";

    if (operation == "request") {
		let data = await playerData.findOne({ username: name });
		if (data) {
            console.log(`Found data for player ${name}: ${data}`);
			delete data.username;
			delete data._id;
		} else {       
            console.log(`No data loaded / found for ${server}, line ${line}`)
            data = {"valid": true};
        }

        let command = `/interface Datastore.ingest('request', 'PlayerData', '${ escapeString(name) }', '${ escapeString(JSON.stringify(data)) }')`;
        console.log(`Sending command to ${server}: ${command}`);

        await sendRcon(server, command);
    } else if (operation == "save") {
        let data = JSON.parse(jsonParts.join(" "));
        data["username"] = name;

        console.log(`Saving data for player ${name}, ${jsonParts.join(" ")}`);
		await playerData.replaceOne({ username: name }, data, { upsert: true });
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
    
    if (parts[2] in prefixes) {
        let message = `:${prefixes[parts[2]]}: | ${content}`;

        let channel = await discordClient.channels.fetch(settings["servers"][server]["chatChannel"]);
        await channel.send({ content: message, allowedMentions: { parse: [] } });
    } else if (exp.test(parts[2])) {
        let message = `${parts[2]} | ${content}`;

        let channel = await discordClient.channels.fetch(settings["servers"][server]["consoleChannel"]);
        await channel.send({ content: message, allowedMentions: { parse: [] } });

        if (parts[2] in alsoToChat) {
            // "<script>" is how Factorio names a kick made by the scenario (e.g. the AFK kick)
            let chatMessage = `:${alsoToChat[parts[2]]}: | ${content.replace("by <script>", "by the server")}`;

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

// Last-resort safety net: log instead of letting Node exit on a stray rejection
process.on("unhandledRejection", error => console.error("Unhandled promise rejection:", error));

main().catch(error => {
    console.error("Fatal error during startup:", error);
    process.exit(1);
});