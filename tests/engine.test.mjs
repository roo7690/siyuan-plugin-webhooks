import assert from "node:assert/strict";
import {createHmac, createHash} from "node:crypto";
import test from "node:test";
import {loadModule} from "./helpers.mjs";

const sha = loadModule("sha256");
const engine = loadModule("engine");
const plain = value => JSON.parse(JSON.stringify(value));

test("SHA-256 and HMAC-SHA256 match Node's crypto, including Unicode and long keys", () => {
    for (const message of ["", "abc", "é漢字🚀".repeat(40), "x".repeat(1000)]) {
        assert.equal(sha.hex(sha.sha256(sha.utf8(message))), createHash("sha256").update(message).digest("hex"));
        for (const key of ["secret", "k".repeat(100)]) {
            assert.equal(sha.hex(sha.hmacSha256(key, message)), createHmac("sha256", key).update(message).digest("hex"));
        }
    }
});

const av = (status, extra = {}) => ({
    id: "20260101000000-tasksdb", name: "Tasks",
    keyValues: [
        {key: {id: "k1", name: "Name", type: "block"}, values: [{blockID: "r1", block: {content: "Launch"}}, ...(extra.row2 ? [{blockID: "r2", block: {content: "Second"}}] : [])]},
        {key: {id: "k2", name: "Status", type: "select"}, values: [{blockID: "r1", mSelect: [{content: status}]}]},
        {key: {id: "k3", name: "Done", type: "checkbox"}, values: [{blockID: "r1", checkbox: {checked: Boolean(extra.done)}}]},
        {key: {id: "k4", name: "Due", type: "date"}, values: [{blockID: "r1", date: {content: Date.UTC(2026, 11, 1), isNotEmpty: true}}]},
        {key: {id: "k5", name: "Updated", type: "updated"}, values: [{blockID: "r1", updated: {content: Date.now()}}]},
    ],
});

test("a field change produces the standardized database.record.updated event", () => {
    const events = plain(engine.diffSnapshots(engine.snapshotDatabase(av("Draft")), engine.snapshotDatabase(av("Published"))));
    assert.equal(events.length, 1, "automatic fields (Updated) are not reported");
    assert.deepEqual(events[0].changes, {Status: {previous: "Draft", current: "Published"}});
    assert.equal(events[0].event, "database.record.updated");
    assert.equal(events[0].databaseId, "20260101000000-tasksdb");
    assert.equal(events[0].recordId, "r1");
    assert.equal(events[0].record.Due, "2026-12-01T00:00:00.000Z");
});

test("created and deleted records are detected; the first snapshot is only a baseline", () => {
    const before = engine.snapshotDatabase(av("Draft"));
    const after = engine.snapshotDatabase(av("Draft", {row2: true}));
    assert.equal(engine.diffSnapshots(undefined, after).length, 0);
    const created = plain(engine.diffSnapshots(before, after));
    assert.equal(created[0].event, "database.record.created");
    assert.deepEqual(created[0].changes, {Name: {previous: null, current: "Second"}});
    const deleted = plain(engine.diffSnapshots(after, before));
    assert.equal(deleted[0].event, "database.record.deleted");
    assert.equal(deleted[0].record.Name, "Second");
});

const subscription = (extra = {}) => engine.normalizeConfig({subscriptions: [{
    id: "s1", url: "https://n8n.test/webhook/x", events: ["database.record.updated", "block.updated"], ...extra,
}]}).subscriptions[0];

test("filters: event type, database, changed fields, notebook and path prefix", () => {
    const event = {event: "database.record.updated", databaseId: "db1", changes: {Status: {}}, notebookId: "nb1", path: "/Projects/A"};
    assert.equal(engine.matches(subscription(), event), true);
    assert.equal(engine.matches(subscription({events: ["block.updated"]}), event), false);
    assert.equal(engine.matches(subscription({databases: ["db2"]}), event), false);
    assert.equal(engine.matches(subscription({fields: ["Owner"]}), event), false);
    assert.equal(engine.matches(subscription({fields: ["Status"]}), event), true);
    assert.equal(engine.matches(subscription({notebooks: ["nb2"]}), event), false);
    assert.equal(engine.matches(subscription({pathPrefix: "/Projects"}), event), true);
    assert.equal(engine.matches(subscription({pathPrefix: "/Proj"}), event), false, "prefix matches whole path segments");
    assert.equal(engine.matches(subscription({enabled: false}), event), false);
});

test("block changes of transactions are coalesced per block", () => {
    const changes = engine.blockChanges([
        {doOperations: [{action: "insert", id: "a"}, {action: "update", id: "a"}, {action: "update", id: "b"}]},
        {doOperations: [{action: "insert", id: "c"}, {action: "delete", id: "c"}, {action: "delete", id: "d"}, {action: "updateAttrViewCell", avID: "x"}]},
    ]);
    assert.deepEqual(Object.fromEntries(changes), {a: "created", b: "updated", d: "deleted"});
    assert.deepEqual([...engine.databaseIDs([{doOperations: [{action: "updateAttrViewCell", avID: "db1"}], undoOperations: [{action: "insert", data: '<div data-av-id="db2"></div>'}]}])].sort(), ["db1", "db2"]);
});

test("the configuration is sanitized and tells what to watch", () => {
    const config = engine.normalizeConfig({pollSeconds: 1, subscriptions: [
        {id: "a", url: " https://x ", events: ["document.created", "nope"], headers: {"X-Ok": "1", "bad header": "2"}},
        {id: "b", url: "https://y", events: ["database.record.updated"], databases: ["db1"]},
        {id: "c", url: "", events: ["block.created"]},
    ]});
    assert.equal(config.pollSeconds, 2);
    assert.equal(config.subscriptions[0].url, "https://x");
    assert.deepEqual(plain(config.subscriptions[0].events), ["document.created"]);
    assert.deepEqual(plain(config.subscriptions[0].headers), {"X-Ok": "1"});
    const watched = engine.needs(config);
    assert.equal(watched.documents, true);
    assert.equal(watched.blocks, false, "a subscription without URL watches nothing");
    assert.deepEqual([...watched.databases], ["db1"]);
});


test("base64 encodes UTF-8 bytes exactly like Node", () => {
    for (const text of ["", "a", "ab", "abc", "n8n — siyuan / é 漢字 🚀", "x".repeat(1001)]) {
        assert.equal(sha.base64(sha.utf8(text)), Buffer.from(text, "utf8").toString("base64"));
    }
});
