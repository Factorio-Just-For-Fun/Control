"use strict";

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { bot, documents, sent, reset } = require("./bot.js");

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
