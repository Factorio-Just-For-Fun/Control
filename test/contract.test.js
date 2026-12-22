"use strict";

// Checks that the bot and the scenario agree on the formats they share, by feeding what the scenario's real
// code writes to the bot, and the bot's answer back to the scenario. Needs lua and a checkout of the scenario
// next to this one, or its path in SCENARIO_DIR; skipped without one, unless SCENARIO_DIR is set (as in CI).

const { test, before, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { bot, documents, sent, reset, SUCCESS } = require("./bot.js");

const scenario = process.env.SCENARIO_DIR ?? path.join(__dirname, "../../scenario");
const skip = !process.env.SCENARIO_DIR && !fs.existsSync(path.join(scenario, "tests/contract.lua")) && "no scenario checkout";
const runScenario = (mode, input) =>
    JSON.parse(execFileSync(process.env.LUA ?? "lua", ["tests/contract.lua", mode], { cwd: scenario, input, encoding: "utf8" }));

let lines;
before(() => { if (!skip) lines = runScenario("lines"); });
beforeEach(reset);

test("every saving preference's save line is stored as it was written", { skip }, async () => {
    assert.equal(lines.saves.length, 4);
    for (const line of lines.saves) {
        await bot.handleDatastoreLine("A", line);
        assert.deepEqual(documents.get("Test_Player-1"), JSON.parse(line.slice("save PlayerData Test_Player-1 ".length)));
    }
});

test("the answer to a request arrives in the scenario unchanged", { skip }, async () => {
    const document = {
        DataSavingPreference: "All",
        Statistics: { Playtime: 100, MapsPlayed: 2 },
        Settings: { JoinMessage: `it's  "quoted" \\ [x]\ttab %s 你好`, Colour: [[1, 2, 3], [4, 5, 6]] },
    };
    documents.set("Test_Player-1", document);
    await bot.handleDatastoreLine("A", lines.request);
    assert.equal(sent.length, 1);

    const { replies, stored } = runScenario("answer", sent[0].command);
    assert.deepEqual(replies, ["expcore-commands.command-ran"]);
    assert.equal(stored.valid, true);
    assert.deepEqual(stored.Settings, document.Settings);
    assert.equal(stored.Statistics.Playtime, 100);
    assert.equal(stored.Statistics.MapsPlayed, 3); // this is their first time on the map
});

test("the reply the bot expects is the scenario's success text", { skip }, () => {
    const locale = fs.readFileSync(path.join(scenario, "locale/en/expcore.cfg"), "utf8");
    assert.equal(locale.match(/^command-ran=(.*)$/m)[1].trim(), SUCCESS.trim());
});

test("every statistic has a label, in the same order", { skip }, () => {
    assert.deepEqual(bot.statLabels.map(([key]) => key), lines.statistics);
});

test("every moderation line has a message", { skip }, () => {
    assert.equal(lines.moderation.length, 3);
    for (const line of lines.moderation) {
        const message = bot.formatModerationEvent("A", JSON.parse(line));
        assert.match(message, /Test\\_Player-1.*Other\\_Player.*a "quoted" reason/);
    }
});

test("a script error has a message", { skip }, () => {
    const message = bot.formatModerationEvent("A", JSON.parse(lines.script_error));
    assert.match(message, /^:warning: .*an event handler.*"went" wrong$/);
});
