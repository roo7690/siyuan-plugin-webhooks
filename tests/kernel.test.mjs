import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import test from "node:test";
import {loadModule} from "./helpers.mjs";

const engine = loadModule("engine");
const sha = loadModule("sha256");
const {WebhooksKernel} = loadModule("webhooks", {"./engine": engine, "./sha256": sha}, {Date, JSON});

/** Manual clock: callbacks run when tick() reaches them. */
function clock() {
    let now = Date.UTC(2026, 10, 27, 12, 0, 0);
    let queue = [];
    return {
        timers: {
            setTimeout: (callback, ms) => {
                const timer = {at: now + ms, callback};
                queue.push(timer);
                return timer;
            },
            clearTimeout: timer => { queue = queue.filter(item => item !== timer); },
            now: () => now,
        },
        async tick(ms) {
            const end = now + ms;
            for (;;) {
                queue.sort((left, right) => left.at - right.at);
                const next = queue[0];
                if (!next || next.at > end) break;
                queue.shift();
                now = next.at;
                next.callback();
                for (let index = 0; index < 20; index++) await Promise.resolve();
                await new Promise(resolve => setImmediate(resolve));
            }
            now = end;
            await new Promise(resolve => setImmediate(resolve));
        },
    };
}

function database(status) {
    return {
        id: "20260101000000-tasksdb", name: "Tasks",
        keyValues: [
            {key: {id: "k1", name: "Name", type: "block"}, values: [{blockID: "20260101000001-record1", block: {content: "Launch"}}]},
            {key: {id: "k2", name: "Status", type: "select"}, values: [{blockID: "20260101000001-record1", mSelect: [{content: status}]}]},
        ],
    };
}

function harness({webhookStatus = [200], config, legacy = false} = {}) {
    const time = clock();
    const state = {
        files: {[legacy ? "/data/storage/petal/siyuan-plugin-webhooks/webhooks.json" : "/data/storage/siyuan-plugin-webhooks/webhooks.json"]: JSON.stringify(config)},
        status: "Draft",
        avUpdated: 100,
        sent: [],
        webhookStatus: [...webhookStatus],
        blocks: {
            "20260101000002-block01": {id: "20260101000002-block01", root_id: "20260101000003-doc0001", box: "20260101000004-nbook01", hpath: "/Projects/Plan", type: "p", subtype: "", markdown: "Hello", content: "Hello"},
        },
        docs: [{id: "20260101000003-doc0001", box: "20260101000004-nbook01", hpath: "/Projects/Plan", content: "Plan", created: "20260101000003"}],
    };
    const ok = data => ({status: 200, json: async () => ({code: 0, msg: "", data}), text: async () => JSON.stringify({code: 0, data})});
    const api = (path, body) => {
        switch (path) {
            case "/api/file/getFile": {
                const content = state.files[body.path];
                return content === undefined ? {status: 202, text: async () => "{\"code\":404,\"msg\":\"not found\"}"} : {status: 200, text: async () => content};
            }
            case "/api/sqlite/flushTransaction": return ok(null);
            case "/api/system/getConf": return ok({conf: {api: {token: "api-token"}}});
            case "/api/file/removeFile": delete state.files[body.path]; return ok(null);
            case "/api/query/sql": {
                if (/MAX\(created\)/.test(body.stmt)) return ok([{created: state.docs.map(doc => doc.created).sort().pop()}]);
                if (/type = 'd' AND created >/.test(body.stmt)) {
                    const after = /created > '(\d+)'/.exec(body.stmt)[1];
                    return ok(state.docs.filter(doc => doc.created > after));
                }
                if (/type = 'd' AND id IN/.test(body.stmt)) return ok(state.docs.filter(doc => body.stmt.includes(doc.id)));
                return ok(Object.values(state.blocks).filter(block => body.stmt.includes(`'${block.id}'`)));
            }
            case "/api/file/readDir": return ok([{name: "20260101000000-tasksdb.json", isDir: false, updated: state.avUpdated}, {name: "x.json", isDir: false, updated: 1}]);
            case "/api/av/getAttributeView": return ok({av: database(state.status)});
            case "/api/av/getAttributeViewBoundBlockIDsByItemIDs": return ok({"20260101000001-record1": "20260101000002-block01"});
            case "/api/network/forwardProxy": {
                // Like SiYuan: only the base64 encoding carries the body ("text" sends nothing).
                assert.equal(body.payloadEncoding, "base64");
                state.sent.push({...body, payload: Buffer.from(body.payload, "base64").toString("utf8")});
                return ok({status: state.webhookStatus.shift() ?? 200, body: "ok"});
            }
            default: throw new Error(`unexpected ${path}`);
        }
    };
    let socket;
    const siyuan = {
        plugin: {name: "siyuan-plugin-webhooks", version: "0.1.0", lifecycle: {}},
        logger: {info: async () => {}, warn: async () => {}},
        rpc: {bind: async () => {}},
        client: {
            fetch: async (path, init) => {
                if (path === "/api/file/putFile") {
                    const body = init.body;
                    const target = /name="path"\r\n\r\n([^\r]+)/.exec(body)[1];
                    state.files[target] = /filename="[^"]+"\r\nContent-Type: application\/json\r\n\r\n([\s\S]*)\r\n--/.exec(body)[1];
                    return {status: 200, json: async () => ({code: 0, msg: ""})};
                }
                return api(path, JSON.parse(init.body));
            },
            socket: async path => {
                socket = {path, open: async () => socket.onopen?.(), close: async () => {}};
                return socket;
            },
        },
    };
    const kernel = new WebhooksKernel(siyuan, time.timers);
    const push = (cmd, data) => kernel.onPush(JSON.stringify({cmd, data}));
    return {kernel, state, time, push, socket: () => socket};
}

const SUBSCRIPTION = {id: "s1", name: "n8n", url: "https://n8n.test/webhook/siyuan", secret: "s3cret"};

test("a database field change is delivered once to n8n, signed, with the standardized payload", async () => {
    const h = harness({config: {subscriptions: [{...SUBSCRIPTION, events: ["database.record.updated"], fields: ["Status"]}]}});
    await h.kernel.start();
    assert.match(h.socket().path, /^\/ws\?app=siyuan-plugin-webhooks&id=kernel-[0-9a-z]+&type=main$/);
    h.state.status = "Published";
    h.state.avUpdated = 200;
    await h.push("transactions", [{doOperations: [{action: "updateAttrViewCell", avID: "20260101000000-tasksdb"}]}]);
    await h.time.tick(400);
    assert.equal(h.state.sent.length, 1);
    const request = h.state.sent[0];
    const payload = JSON.parse(request.payload);
    assert.equal(request.url, SUBSCRIPTION.url);
    assert.equal(request.payloadEncoding, "base64", "base64: SiYuan sends the decoded bytes, exactly what was signed");
    assert.equal(payload.event, "database.record.updated");
    assert.equal(payload.databaseId, "20260101000000-tasksdb");
    assert.equal(payload.recordId, "20260101000001-record1");
    assert.equal(payload.documentId, "20260101000003-doc0001");
    assert.deepEqual(payload.changes, {Status: {previous: "Draft", current: "Published"}});
    const headers = Object.assign({}, ...request.headers);
    assert.equal(headers["X-SiYuan-Signature"], `sha256=${createHmac("sha256", "s3cret").update(request.payload).digest("hex")}`);
    assert.equal(headers["X-SiYuan-Event"], "database.record.updated");
    assert.equal(h.kernel.deliveries[0].status, "delivered");
    // The periodic check sees no further change: nothing is sent twice.
    await h.time.tick(15000);
    assert.equal(h.state.sent.length, 1);
    await h.kernel.stop();
});

test("database changes are also caught by polling, without the kernel channel", async () => {
    const h = harness({config: {pollSeconds: 5, subscriptions: [{...SUBSCRIPTION, events: ["database.record.updated"]}]}});
    await h.kernel.start();
    h.state.status = "Done";
    h.state.avUpdated = 300;
    await h.time.tick(5100);
    assert.equal(h.state.sent.length, 1);
    assert.equal(JSON.parse(h.state.sent[0].payload).changes.Status.current, "Done");
    await h.kernel.stop();
});

test("typing in a block gives one block.updated and one document.updated after a pause", async () => {
    const h = harness({config: {subscriptions: [{...SUBSCRIPTION, events: ["block.updated", "document.updated"], pathPrefix: "/Projects"}]}});
    await h.kernel.start();
    for (let index = 0; index < 5; index++) {
        await h.push("transactions", [{doOperations: [{action: "update", id: "20260101000002-block01"}]}]);
        await h.time.tick(300);
    }
    assert.equal(h.state.sent.length, 0, "debounced while typing");
    await h.time.tick(2500);
    const events = h.state.sent.map(request => JSON.parse(request.payload));
    assert.deepEqual(events.map(event => event.event).sort(), ["block.updated", "document.updated"]);
    const block = events.find(event => event.event === "block.updated");
    assert.equal(block.blockId, "20260101000002-block01");
    assert.equal(block.documentId, "20260101000003-doc0001");
    assert.equal(block.content, "Hello");
    await h.kernel.stop();
});

test("document creation, renaming and deletion become document events", async () => {
    const h = harness({config: {subscriptions: [{...SUBSCRIPTION, events: ["document.created", "document.renamed", "document.deleted"]}]}});
    await h.kernel.start();
    h.state.docs.push({id: "20260102000000-newdoc1", box: "20260101000004-nbook01", hpath: "/Projects/New", content: "New", created: "20260102000000"});
    await h.time.tick(5100);
    h.state.docs[1].content = "Renamed";
    await h.push("rename", {box: "20260101000004-nbook01", id: "20260102000000-newdoc1", path: "/20260102000000-newdoc1.sy", title: "Renamed"});
    await h.push("removeDoc", {ids: ["20260102000000-newdoc1"]});
    await h.time.tick(10);
    const events = h.state.sent.map(request => JSON.parse(request.payload));
    assert.deepEqual(events.map(event => event.event), ["document.created", "document.renamed", "document.deleted"]);
    assert.equal(events[1].title, "Renamed");
    assert.equal(events[1].previous.title, "New");
    assert.equal(events[2].path, "/Projects/New");
    await h.kernel.stop();
});

test("server errors are retried with backoff; client errors are not", async () => {
    const h = harness({webhookStatus: [503, 500, 200], config: {subscriptions: [{...SUBSCRIPTION, events: ["document.deleted"]}]}});
    await h.kernel.start();
    await h.push("removeDoc", {ids: ["20260101000003-doc0001"]});
    await h.time.tick(10);
    assert.equal(h.kernel.deliveries[0].status, "pending");
    await h.time.tick(5000);
    await h.time.tick(30000);
    assert.equal(h.state.sent.length, 3);
    assert.equal(h.kernel.deliveries[0].status, "delivered");
    assert.equal(h.kernel.deliveries[0].attempts, 3);

    const rejected = harness({webhookStatus: [404], config: {subscriptions: [{...SUBSCRIPTION, events: ["document.deleted"]}]}});
    await rejected.kernel.start();
    await rejected.push("removeDoc", {ids: ["20260101000003-doc0001"]});
    await rejected.time.tick(700000);
    assert.equal(rejected.state.sent.length, 1);
    assert.equal(rejected.kernel.deliveries[0].status, "failed");
    assert.match(rejected.kernel.deliveries[0].error, /HTTP 404/);
    await h.kernel.stop();
    await rejected.kernel.stop();
});

test("the test button sends a flagged sample and saved configurations are persisted", async () => {
    const h = harness({config: {subscriptions: [{...SUBSCRIPTION, events: ["database.record.updated"]}]}});
    await h.kernel.start();
    const testing = h.kernel.test("s1");
    await h.time.tick(200);
    const delivery = await testing;
    assert.equal(delivery.status, "delivered");
    assert.equal(JSON.parse(h.state.sent[0].payload).test, true);
    await h.kernel.saveConfig({subscriptions: [{...SUBSCRIPTION, name: "renamed", events: ["block.created"]}]});
    const stored = JSON.parse(h.state.files["/data/storage/siyuan-plugin-webhooks/webhooks.json"]);
    assert.equal(stored.subscriptions[0].name, "renamed");
    await h.kernel.stop();
    assert.ok(h.state.files["/temp/siyuan-plugin-webhooks/deliveries.json"], "the delivery log is saved, outside the plugin's watched data folder");
    assert.ok(Object.keys(h.state.files).every(path => !path.includes("/petal/")), "nothing written under data/storage/petal");
});

test("a configuration in the former petal folder is migrated once, then removed", async () => {
    const h = harness({legacy: true, config: {subscriptions: [{...SUBSCRIPTION, events: ["document.deleted"]}]}});
    await h.kernel.start();
    assert.equal(h.kernel.config.subscriptions[0].id, "s1");
    assert.ok(h.state.files["/data/storage/siyuan-plugin-webhooks/webhooks.json"]);
    assert.equal(h.state.files["/data/storage/petal/siyuan-plugin-webhooks/webhooks.json"], undefined);
    await h.kernel.stop();
});


test("without its own secret, a webhook is signed with the SiYuan API token (never sent)", async () => {
    const h = harness({config: {subscriptions: [{...SUBSCRIPTION, secret: "", events: ["document.deleted"]}]}});
    await h.kernel.start();
    await h.push("removeDoc", {ids: ["20260101000003-doc0001"]});
    await h.time.tick(10);
    const request = h.state.sent[0];
    const headers = Object.assign({}, ...request.headers);
    assert.equal(headers["X-SiYuan-Signature"], `sha256=${createHmac("sha256", "api-token").update(request.payload).digest("hex")}`);
    assert.ok(!JSON.stringify(request).includes("api-token"), "the token itself is not in the request");
    await h.kernel.stop();
});
