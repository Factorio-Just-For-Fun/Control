"use strict";

const { test, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { bot, directory, documents, sent, logged, reset } = require("./bot.js");

beforeEach(reset);

test("a save replaces the document and a request is answered with it", async () => {
    await bot.handleDatastoreLine("A", 'save PlayerData Someone {"Statistics":{"Playtime":5},"Settings":{"JoinMessage":"a  b"}}');
    assert.deepEqual(documents.get("Someone"), { Statistics: { Playtime: 5 }, Settings: { JoinMessage: "a  b" } });
    await bot.handleDatastoreLine("A", "request PlayerData Someone");
    assert.equal(sent.length, 1);
    assert.match(sent[0].command, /^\/interface Datastore\.ingest\('request', 'PlayerData', 'Someone', '.*'\)$/);
});

test("a player without a document gets an empty one", async () => {
    await bot.handleDatastoreLine("A", "request PlayerData Nobody");
    assert.ok(sent[0].command.includes(bot.escapeString('{"valid":true}')));
});

test("PD-015: an answer the scenario refuses is a failure", async () => {
    const send = bot.rcons.A.send;
    bot.rcons.A.send = async () => "Command failed to run: Datastore not found PlayerData\n";
    try {
        await assert.rejects(bot.handleDatastoreLine("A", "request PlayerData Someone"), /refused the answer: .*Datastore not found/);
        await bot.handleDatastoreLineWithRetry("A", "request PlayerData Someone");
        assert.equal(logged.length, 1);
    } finally {
        bot.rcons.A.send = send;
    }
});

// Run a line through the retry handler with the waits between attempts skipped
async function handleWithoutWaiting(t, line) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let done = false;
    const handled = bot.handleDatastoreLineWithRetry("A", line).finally(() => { done = true; });
    while (!done) {
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(5000);
    }
    await handled;
}

test("PD-003: a request that fails is tried again", async t => {
    let failures = 2;
    const findOne = t.mock.method(bot.playerData, "findOne", async () => {
        if (failures-- > 0) throw new Error("database down");
        return null;
    });
    await handleWithoutWaiting(t, "request PlayerData Someone 100");
    assert.equal(findOne.mock.callCount(), 3);
    assert.equal(sent.length, 1);
});

test("PD-003: a request is given up after a few attempts, and not repeated if the game may have it", async t => {
    const findOne = t.mock.method(bot.playerData, "findOne", async () => { throw new Error("database down"); });
    await handleWithoutWaiting(t, "request PlayerData Someone");
    assert.equal(findOne.mock.callCount(), 6);

    findOne.mock.mockImplementation(async () => null);
    const send = t.mock.method(bot.rcons.A, "send", async () => { throw Object.assign(new Error("timeout"), { sent: true }); });
    await bot.handleDatastoreLineWithRetry("A", "request PlayerData Someone");
    assert.equal(send.mock.callCount(), 1);
});

test("PD-003: the tag of a request is sent back", async () => {
    await bot.handleDatastoreLine("A", "request PlayerData Someone 1234");
    assert.ok(sent[0].command.endsWith(", '1234')"));
});

test("PD-003: only the last request of a player in a batch is answered", () => {
    const lines = ["request PlayerData X 1", "request PlayerData Y 1", "request PlayerData X 1", "save PlayerData Y {}"];
    assert.deepEqual(lines.map((_, i) => bot.isStaleRequest(lines, i)), [true, true, false, false]);
});

test("PD-008: the valid flag is neither stored nor sent", async () => {
    await bot.handleDatastoreLine("A", 'save PlayerData Someone {"valid":true,"Settings":{}}');
    assert.deepEqual(documents.get("Someone"), { Settings: {} });
    documents.set("Someone", { valid: false });
    await bot.handleDatastoreLine("A", "request PlayerData Someone");
    assert.ok(!sent[0].command.includes("valid"));
});

test("PD-006: a request is answered with a save another server's reader has not handled yet", async () => {
    const filename = path.join(directory, "B", "datastore.out");
    const handled = 'save PlayerData Someone {"Statistics":{"Playtime":1}}\n';
    fs.writeFileSync(filename, handled + 'save PlayerData Someone {"Statistics":{"Playtime":2}}\nsave PlayerData Someone {"Stat');
    const position = { inode: fs.statSync(filename).ino, offset: handled.length };
    bot.datastoreReaders.set("B", { filename, position: () => position });
    documents.set("Someone", { Statistics: { Playtime: 1 } });

    const answered = async server => {
        sent.length = 0;
        await bot.handleDatastoreLine(server, "request PlayerData Someone");
        return sent[0].command;
    };
    const playtime = value => bot.escapeString(`{"Statistics":{"Playtime":${value}}}`);
    assert.ok((await answered("A")).includes(playtime(2)), "the unhandled save");
    assert.ok((await answered("B")).includes(playtime(1)), "a server's own file is read in order");

    // the same save in a file that is being rotated out
    fs.renameSync(filename, `${filename}.old`);
    position.old = { inode: position.inode, offset: position.offset };
    position.inode = null;
    position.offset = 0;
    assert.ok((await answered("A")).includes(playtime(2)), "the rotated file");
    position.old.offset = fs.statSync(`${filename}.old`).size;
    assert.ok((await answered("A")).includes(playtime(1)), "nothing left to handle");
    fs.unlinkSync(`${filename}.old`);
    bot.datastoreReaders.clear();
});

test("PD-014: starting without a saved position reports the lines it skips, and reads new ones", async () => {
    const filename = path.join(directory, "A", "datastore.out");
    fs.writeFileSync(filename, 'save PlayerData Skipped {"Settings":{}}\n');
    bot.watchDatastore("A", filename); // runs until the test process ends
    const until = async condition => { while (!condition()) await new Promise(resolve => setTimeout(resolve, 20)); };
    await until(() => logged.length > 0);
    assert.match(logged[0], /No saved datastore position for A .*skipping the 40 bytes/);
    fs.appendFileSync(filename, 'save PlayerData Someone {"Settings":{}}\n');
    await until(() => documents.has("Someone"));
    assert.ok(!documents.has("Skipped"));
});

after(() => setImmediate(() => process.exit()));
