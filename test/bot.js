"use strict";

// Loads index.js for the tests: with made-up settings, without starting it, and with the parts that reach
// a game server or the database replaced by fakes.

const fs = require("fs");
const os = require("os");
const path = require("path");

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "control-test-"));
process.on("exit", () => fs.rmSync(directory, { recursive: true, force: true }));

const serverSettings = name => ({ scenario: true, datastore: path.join(directory, name, "datastore.out") });
const settingsFile = path.join(directory, "settings.json");
fs.writeFileSync(settingsFile, JSON.stringify({
    database: { host: "mongodb://127.0.0.1:1/", database: "test", collection: "test" },
    stateDirectory: path.join(directory, "state"),
    servers: { A: serverSettings("A"), B: serverSettings("B") },
}));
for (const name of ["A", "B"]) fs.mkdirSync(path.join(directory, name));

process.env.CONTROL_SETTINGS = settingsFile;
process.env.CONTROL_TEST = "1";
const bot = require("../index.js");

// The bot logs every line and command it handles
const logged = [];
console.log = () => {};
console.error = (...args) => logged.push(args.map(String).join(" "));

const documents = new Map();
bot.playerData.findOne = async ({ username }) => {
    const document = documents.get(username);
    return document ? { _id: 1, ...structuredClone(document), username } : null;
};
bot.playerData.replaceOne = async ({ username }, document) => {
    const { username: _, ...rest } = document;
    documents.set(username, rest);
};

const SUCCESS = "Command Complete\n";
const sent = [];
for (const server of ["A", "B"]) {
    bot.rcons[server] = { send: async command => { sent.push({ server, command }); return SUCCESS; } };
}

function reset() {
    documents.clear();
    sent.length = logged.length = 0;
}

module.exports = { bot, directory, documents, sent, logged, reset, SUCCESS };
