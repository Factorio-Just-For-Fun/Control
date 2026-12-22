"use strict";

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { bot, documents, sent, logged, reset } = require("./bot.js");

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
