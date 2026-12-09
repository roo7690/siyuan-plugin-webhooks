/**
 * SiYuan Webhooks — kernel side (the class; kernel.ts only starts it). Runs inside the SiYuan kernel (no window needed):
 * listens to the kernel's push channel, turns document, block and database changes into
 * events, filters them per subscription and delivers signed HTTP webhooks with retries.
 */
import type * as kernel from "siyuan/kernel";
import {
    DEFAULT_CONFIG,
    blockChanges,
    buildPayload,
    databaseIDs,
    diffSnapshots,
    matches,
    needs,
    normalizeConfig,
    sampleEvent,
    snapshotDatabase,
    type DatabaseSnapshot,
    type EventType,
    type Subscription,
    type WebhookEvent,
    type WebhooksConfig,
} from "./engine";
import {base64, hex, hmacSha256, utf8} from "./sha256";

const RETRY_DELAYS = [5000, 30000, 120000, 600000];
const BLOCK_DEBOUNCE = 2000;
const LOG_SIZE = 200;
const ID_PATTERN = /\d{14}-[0-9a-z]{7}/g;

export interface Delivery {
    id: string;
    subscriptionId: string;
    subscriptionName: string;
    event: EventType;
    url: string;
    attempts: number;
    status: "pending" | "delivered" | "failed";
    httpStatus: number | null;
    error: string;
    createdAt: string;
    updatedAt: string;
    test: boolean;
    body: string;
}

interface Timers {
    setTimeout: (callback: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
    now: () => number;
}

type BlockInfo = {id: string; root_id: string; box: string; hpath: string; type: string; subtype: string; markdown: string; content: string;};

export class WebhooksKernel {
    config: WebhooksConfig = DEFAULT_CONFIG;
    readonly deliveries: Delivery[] = [];
    private readonly snapshots = new Map<string, DatabaseSnapshot>();
    private readonly modified = new Map<string, number>();
    private readonly blockCache = new Map<string, BlockInfo>();
    private readonly docCache = new Map<string, {title: string; path: string; notebookId: string;}>();
    private readonly pendingBlocks = new Map<string, "created" | "updated" | "deleted">();
    private readonly forcedDatabases = new Set<string>();
    private socket: kernel.IWebSocket | null = null;
    private socketState: "connecting" | "connected" | "disconnected" = "disconnected";
    private pollTimer: unknown = null;
    private blockTimer: unknown = null;
    private scanTimer: unknown = null;
    private reconnectTimer: unknown = null;
    private logTimer: unknown = null;
    private scanning = false;
    private scanAgain = false;
    private lastCreated = "";
    private running = false;
    private lastEventAt: string | null = null;
    private lastError = "";
    private tokenCache: {value: string; at: number;} | null = null;
    private sequence = 0;

    constructor(private readonly siyuan: kernel.ISiyuan, private readonly timers: Timers) {}

    private get name(): string {
        return this.siyuan.plugin.name;
    }

    /**
     * Not under data/storage/petal/<plugin>/: every write there makes SiYuan reload the
     * plugin's window part, which closed open dialogs ("Plugin lifecycle has ended").
     * The configuration stays synchronized (data/storage); the delivery log is local (temp).
     */
    private path(file: string): string {
        return file === "deliveries.json" ? `/temp/${this.name}/${file}` : `/data/storage/${this.name}/${file}`;
    }

    private legacyPath(file: string): string {
        return `/data/storage/petal/${this.name}/${file}`;
    }

    /* ------------------------------------------------------------- kernel API */

    async api<T = any>(path: string, data: unknown = {}): Promise<T> {
        const response = await this.siyuan.client.fetch(path as kernel.TRequestPath, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(data),
        });
        const result = await response.json() as {code: number; msg: string; data: T;};
        if (result.code !== 0) throw new Error(`${path}: ${result.msg || `code ${result.code}`}`);
        return result.data;
    }

    private async readJSON(file: string, path = this.path(file)): Promise<unknown> {
        const response = await this.siyuan.client.fetch("/api/file/getFile", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({path}),
        });
        if (response.status !== 200) return undefined;
        const text = await response.text();
        try {
            const parsed = JSON.parse(text);
            // getFile answers missing files with a {code, msg} envelope.
            if (parsed && typeof parsed === "object" && "code" in parsed && "msg" in parsed && !("version" in parsed)) return undefined;
            return parsed;
        } catch {
            return undefined;
        }
    }

    private async writeJSON(file: string, value: unknown): Promise<void> {
        const boundary = `----siyuan-webhooks-${this.timers.now()}`;
        const part = (name: string, content: string, extra = "") =>
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${extra}\r\n\r\n${content}\r\n`;
        const body = part("path", this.path(file)) + part("isDir", "false") +
            part("file", JSON.stringify(value, null, 2), `; filename="${file}"\r\nContent-Type: application/json`) +
            `--${boundary}--\r\n`;
        const response = await this.siyuan.client.fetch("/api/file/putFile", {
            method: "POST",
            headers: {"Content-Type": `multipart/form-data; boundary=${boundary}`},
            body,
        });
        const result = await response.json() as {code: number; msg: string;};
        if (result.code !== 0) throw new Error(`putFile: ${result.msg}`);
    }

    private async sql<T>(stmt: string): Promise<T[]> {
        return await this.api<T[]>("/api/query/sql", {stmt}) || [];
    }

    private async flush(): Promise<void> {
        await this.api("/api/sqlite/flushTransaction").catch((): void => undefined);
    }

    /* -------------------------------------------------------------- lifecycle */

    async load(): Promise<void> {
        const {rpc} = this.siyuan;
        await rpc.bind("getConfig", () => this.config, "Current webhooks configuration");
        await rpc.bind("saveConfig", (config: unknown) => this.saveConfig(config), "Save and apply a configuration");
        await rpc.bind("status", () => this.status(), "Runtime status");
        await rpc.bind("deliveries", () => this.deliveries.map(delivery => ({...delivery, body: ""})), "Recent deliveries");
        await rpc.bind("delivery", (id: string) => this.deliveries.find(item => item.id === id) || null, "One delivery with its body");
        await rpc.bind("test", (subscriptionId: string, event?: EventType) => this.test(subscriptionId, event), "Send a test event");
        await rpc.bind("redeliver", (id: string) => this.redeliver(id), "Send a delivery again");
    }

    async start(): Promise<void> {
        this.running = true;
        let stored = await this.readJSON("webhooks.json");
        if (stored === undefined) {
            // One-time migration from the former location (data/storage/petal/<plugin>/).
            stored = await this.readJSON("webhooks.json", this.legacyPath("webhooks.json"));
            if (stored !== undefined) {
                await this.writeJSON("webhooks.json", normalizeConfig(stored));
                for (const file of ["webhooks.json", "deliveries.json"]) {
                    await this.api("/api/file/removeFile", {path: this.legacyPath(file)}).catch((): void => undefined);
                }
            }
        }
        this.config = normalizeConfig(stored ?? DEFAULT_CONFIG);
        const log = await this.readJSON("deliveries.json");
        if (Array.isArray(log)) this.deliveries.push(...(log as Delivery[]).slice(0, LOG_SIZE));
        await this.baseline();
        await this.connect();
        this.schedulePoll();
        await this.siyuan.logger.info(`started with ${this.config.subscriptions.length} subscription(s)`);
    }

    async stop(): Promise<void> {
        this.running = false;
        for (const timer of [this.pollTimer, this.blockTimer, this.scanTimer, this.reconnectTimer, this.logTimer]) {
            if (timer) this.timers.clearTimeout(timer);
        }
        await this.socket?.close().catch((): void => undefined);
        this.socket = null;
        await this.persistLog();
    }

    async saveConfig(value: unknown): Promise<WebhooksConfig> {
        const config = normalizeConfig(value);
        await this.writeJSON("webhooks.json", config);
        this.config = config;
        await this.baseline();
        this.schedulePoll();
        return config;
    }

    status() {
        const watched = needs(this.config);
        return {
            running: this.running,
            socket: this.socketState,
            subscriptions: this.config.subscriptions.length,
            active: this.config.subscriptions.filter(item => item.enabled && item.url).length,
            databases: this.snapshots.size,
            watching: {documents: watched.documents, blocks: watched.blocks, databases: watched.databases === "all" ? "all" : [...watched.databases || []]},
            pending: this.deliveries.filter(item => item.status === "pending").length,
            lastEventAt: this.lastEventAt,
            lastError: this.lastError,
        };
    }

    /** Reference state: snapshots and last document, so only later changes are reported. */
    private async baseline(): Promise<void> {
        const watched = needs(this.config);
        for (const id of [...this.snapshots.keys()]) {
            if (watched.databases !== "all" && !watched.databases?.has(id)) {
                this.snapshots.delete(id);
                this.modified.delete(id);
            }
        }
        await this.scanDatabases(true);
        if (watched.documents && !this.lastCreated) {
            await this.flush();
            const rows = await this.sql<{created: string;}>("SELECT MAX(created) AS created FROM blocks WHERE type = 'd'");
            this.lastCreated = rows[0]?.created || "";
        }
    }

    /* ----------------------------------------------------------- push channel */

    private async connect(): Promise<void> {
        if (!this.running) return;
        this.socketState = "connecting";
        try {
            const socket = await this.siyuan.client.socket(`/ws?app=${this.name}&id=kernel-${this.timers.now().toString(36)}&type=main`);
            socket.onopen = () => {
                this.socketState = "connected";
            };
            socket.onmessage = event => {
                if (typeof event.data === "string") void this.onPush(event.data).catch(error => this.fail(error));
            };
            // SiYuan closes sessions that do not answer its pings (about every minute).
            socket.onping = event => {
                void socket.pong(event.data).catch((): void => undefined);
            };
            socket.onclose = () => this.reconnect();
            socket.onerror = () => this.reconnect();
            this.socket = socket;
            await socket.open();
        } catch (error) {
            this.fail(error);
            this.reconnect();
        }
    }

    private reconnect() {
        this.socketState = "disconnected";
        this.socket = null;
        if (!this.running || this.reconnectTimer) return;
        // Databases keep being polled meanwhile; block events need the channel.
        this.reconnectTimer = this.timers.setTimeout(() => {
            this.reconnectTimer = null;
            void this.connect();
        }, 3000);
    }

    async onPush(text: string): Promise<void> {
        let message: {cmd?: string; data?: unknown;};
        try {
            message = JSON.parse(text);
        } catch {
            return;
        }
        const watched = needs(this.config);
        switch (message.cmd) {
            case "transactions": {
                if (watched.blocks) {
                    for (const [id, change] of blockChanges(message.data)) {
                        const previous = this.pendingBlocks.get(id);
                        if (change === "deleted" && previous === "created") this.pendingBlocks.delete(id);
                        else if (!(change === "updated" && previous === "created")) this.pendingBlocks.set(id, change);
                    }
                    if (this.pendingBlocks.size) this.scheduleBlocks();
                }
                if (watched.databases) {
                    for (const id of databaseIDs(message.data)) this.forcedDatabases.add(id);
                    if (this.forcedDatabases.size) this.scheduleScan(300);
                }
                break;
            }
            case "rename":
                if (watched.documents) await this.documentEvent("document.renamed", message.data);
                break;
            case "moveDoc":
            case "moveDocs":
                if (watched.documents) await this.documentEvent("document.moved", message.data);
                break;
            case "removeDoc":
                if (watched.documents) await this.documentEvent("document.deleted", message.data);
                break;
        }
    }

    /* ------------------------------------------------------- document events */

    private async documentInfo(ids: string[]): Promise<Map<string, {title: string; path: string; notebookId: string;}>> {
        const found = new Map<string, {title: string; path: string; notebookId: string;}>();
        if (!ids.length) return found;
        await this.flush();
        const rows = await this.sql<{id: string; box: string; hpath: string; content: string;}>(
            `SELECT id, box, hpath, content FROM blocks WHERE type = 'd' AND id IN (${ids.map(id => `'${id}'`).join(",")})`);
        for (const row of rows) {
            const info = {title: row.content, path: row.hpath, notebookId: row.box};
            found.set(row.id, info);
            this.docCache.set(row.id, info);
        }
        return found;
    }

    private async documentEvent(event: EventType, data: unknown): Promise<void> {
        // Payloads differ per command: take the explicit "ids" list, else every ID it mentions.
        const listed = Array.isArray((data as {ids?: unknown;})?.ids) ? (data as {ids: unknown[];}).ids.filter((id): id is string => typeof id === "string") : null;
        const ids = listed || [...new Set(JSON.stringify(data ?? "").match(ID_PATTERN) || [])];
        const deleted = event === "document.deleted";
        // Previous state first: documentInfo() refreshes the cache.
        const previous = new Map(ids.map(id => [id, this.docCache.get(id)]));
        const current = deleted ? new Map<string, {title: string; path: string; notebookId: string;}>() : await this.documentInfo(ids);
        for (const id of ids) {
            const before = previous.get(id);
            const now = current.get(id);
            // Mentioned IDs that are not documents (notebooks, parents…) are skipped.
            if (deleted ? !listed && !before : !now) continue;
            const info = now || before;
            this.emit({
                event,
                documentId: id,
                notebookId: info?.notebookId ?? null,
                path: info?.path ?? null,
                title: info?.title ?? null,
                ...(before && (event === "document.renamed" || event === "document.moved") ?
                    {previous: {title: before.title, path: before.path, notebookId: before.notebookId}} : {}),
            });
            if (deleted) this.docCache.delete(id);
        }
    }

    private async pollDocuments(): Promise<void> {
        if (!needs(this.config).documents) return;
        await this.flush();
        const rows = await this.sql<{id: string; box: string; hpath: string; content: string; created: string;}>(
            `SELECT id, box, hpath, content, created FROM blocks WHERE type = 'd' AND created > '${this.lastCreated.replace(/'/g, "")}' ORDER BY created LIMIT 200`);
        for (const row of rows) {
            this.lastCreated = row.created > this.lastCreated ? row.created : this.lastCreated;
            this.docCache.set(row.id, {title: row.content, path: row.hpath, notebookId: row.box});
            this.emit({event: "document.created", documentId: row.id, notebookId: row.box, path: row.hpath, title: row.content});
        }
    }

    /* ---------------------------------------------------------- block events */

    private scheduleBlocks() {
        // Typing produces many updates: one event per block after a pause.
        if (this.blockTimer) this.timers.clearTimeout(this.blockTimer);
        this.blockTimer = this.timers.setTimeout(() => {
            this.blockTimer = null;
            void this.flushBlocks().catch(error => this.fail(error));
        }, BLOCK_DEBOUNCE);
    }

    async flushBlocks(): Promise<void> {
        const changes = new Map(this.pendingBlocks);
        this.pendingBlocks.clear();
        if (!changes.size) return;
        const alive = [...changes].filter(([, change]) => change !== "deleted").map(([id]) => id);
        if (alive.length) {
            await this.flush();
            for (let index = 0; index < alive.length; index += 100) {
                const ids = alive.slice(index, index + 100).map(id => `'${id}'`).join(",");
                for (const row of await this.sql<BlockInfo>(`SELECT id, root_id, box, hpath, type, subtype, markdown, content FROM blocks WHERE id IN (${ids})`)) {
                    this.blockCache.set(row.id, row);
                }
            }
            while (this.blockCache.size > 5000) this.blockCache.delete(this.blockCache.keys().next().value!);
        }
        const touchedDocuments = new Map<string, {info: BlockInfo; blockIds: string[];}>();
        for (const [id, change] of changes) {
            const info = this.blockCache.get(id);
            if (change !== "deleted" && !info) continue; // Not indexed (e.g. removed meanwhile).
            if (info?.type === "d") continue; // Documents have their own events.
            this.emit({
                event: `block.${change}` as EventType,
                blockId: id,
                documentId: info?.root_id ?? null,
                notebookId: info?.box ?? null,
                path: info?.hpath ?? null,
                type: info?.type ?? null,
                subtype: info?.subtype ?? null,
                ...(change === "deleted" ? {} : {content: info.content, markdown: info.markdown}),
            });
            if (info?.root_id) {
                const touched = touchedDocuments.get(info.root_id) || {info, blockIds: []};
                touched.blockIds.push(id);
                touchedDocuments.set(info.root_id, touched);
            }
            if (change === "deleted") this.blockCache.delete(id);
        }
        // One document.updated per document and pause, listing its changed blocks.
        for (const [documentId, {info, blockIds}] of touchedDocuments) {
            this.emit({
                event: "document.updated", documentId, notebookId: info.box, path: info.hpath,
                title: this.docCache.get(documentId)?.title ?? null, blockIds,
            });
        }
    }

    /* ------------------------------------------------------- database events */

    private scheduleScan(delay: number) {
        if (this.scanTimer) this.timers.clearTimeout(this.scanTimer);
        this.scanTimer = this.timers.setTimeout(() => {
            this.scanTimer = null;
            void this.scanDatabases(false).catch(error => this.fail(error));
        }, delay);
    }

    /** Diff the watched databases whose file changed (or that a transaction touched). */
    async scanDatabases(baselineOnly: boolean): Promise<void> {
        const watched = needs(this.config).databases;
        if (!watched) return;
        if (this.scanning) {
            this.scanAgain = true;
            return;
        }
        this.scanning = true;
        try {
            const entries = await this.api<Array<{name: string; isDir: boolean; updated: number;}>>("/api/file/readDir", {path: "/data/storage/av"})
                .catch((): Array<{name: string; isDir: boolean; updated: number;}> => []);
            const nowSeconds = Math.floor(this.timers.now() / 1000);
            for (const entry of entries) {
                if (entry.isDir || !/^\d{14}-[0-9a-z]{7}\.json$/.test(entry.name)) continue;
                const id = entry.name.slice(0, -5);
                if (watched !== "all" && !watched.has(id)) continue;
                const seen = this.modified.get(id);
                // Same-second edits share a modification time: re-check recent files.
                const changed = seen === undefined || entry.updated !== seen || entry.updated >= nowSeconds - 2 || this.forcedDatabases.has(id);
                this.forcedDatabases.delete(id);
                if (!changed) continue;
                const data = await this.api<{av: any;}>("/api/av/getAttributeView", {id}).catch((): undefined => undefined);
                if (!data?.av?.keyValues) continue;
                const snapshot = snapshotDatabase(data.av);
                const previous = this.snapshots.get(id);
                this.snapshots.set(id, snapshot);
                this.modified.set(id, entry.updated);
                if (baselineOnly || !previous) continue;
                const events = diffSnapshots(previous, snapshot);
                if (events.length) await this.enrichRecords(id, events);
                for (const event of events) this.emit(event);
            }
        } finally {
            this.scanning = false;
            if (this.scanAgain) {
                this.scanAgain = false;
                this.scheduleScan(200);
            }
        }
    }

    /** Bound block and its document for each record (detached rows have none). */
    private async enrichRecords(databaseId: string, events: WebhookEvent[]): Promise<void> {
        const itemIDs = events.map(event => String(event.recordId));
        const bound = await this.api<Record<string, string>>("/api/av/getAttributeViewBoundBlockIDsByItemIDs", {avID: databaseId, itemIDs})
            .catch((): Record<string, string> => ({}));
        const blocks = Object.values(bound || {}).filter(Boolean);
        const roots = new Map<string, {root_id: string; box: string; hpath: string;}>();
        if (blocks.length) {
            for (const row of await this.sql<{id: string; root_id: string; box: string; hpath: string;}>(
                `SELECT id, root_id, box, hpath FROM blocks WHERE id IN (${blocks.map(id => `'${id}'`).join(",")})`)) {
                roots.set(row.id, row);
            }
        }
        for (const event of events) {
            const blockId = bound?.[String(event.recordId)] || null;
            const root = blockId ? roots.get(blockId) : undefined;
            event.blockId = blockId;
            event.documentId = root?.root_id ?? null;
            event.notebookId = root?.box ?? null;
            event.path = root?.hpath ?? null;
        }
    }

    private schedulePoll() {
        if (this.pollTimer) this.timers.clearTimeout(this.pollTimer);
        if (!this.running) return;
        this.pollTimer = this.timers.setTimeout(() => {
            this.pollTimer = null;
            void (async () => {
                await this.scanDatabases(false);
                await this.pollDocuments();
            })().catch(error => this.fail(error)).finally(() => this.schedulePoll());
        }, this.config.pollSeconds * 1000);
    }

    /* --------------------------------------------------------------- delivery */

    /** Deliver an event to every matching subscription; returns how many matched. */
    emit(event: WebhookEvent): number {
        this.lastEventAt = new Date(this.timers.now()).toISOString();
        let matched = 0;
        for (const subscription of this.config.subscriptions) {
            if (matches(subscription, event)) {
                this.enqueue(subscription, event, false);
                matched++;
            }
        }
        return matched;
    }

    private enqueue(subscription: Subscription, event: WebhookEvent, test: boolean): Delivery {
        const now = new Date(this.timers.now()).toISOString();
        const id = `${this.timers.now().toString(36)}-${(++this.sequence).toString(36)}`;
        const delivery: Delivery = {
            id, subscriptionId: subscription.id, subscriptionName: subscription.name, event: event.event,
            url: subscription.url, attempts: 0, status: "pending", httpStatus: null, error: "",
            createdAt: now, updatedAt: now, test,
            body: JSON.stringify(buildPayload(event, subscription, {deliveryId: id, timestamp: now, test})),
        };
        this.deliveries.unshift(delivery);
        this.deliveries.splice(LOG_SIZE);
        void this.attempt(delivery);
        return delivery;
    }

    private async attempt(delivery: Delivery): Promise<void> {
        const subscription = this.config.subscriptions.find(item => item.id === delivery.subscriptionId);
        delivery.attempts++;
        const headers: Record<string, string> = {
            ...(subscription?.headers || {}),
            "User-Agent": `siyuan-webhooks/${this.siyuan.plugin.version}`,
            "X-SiYuan-Event": delivery.event,
            "X-SiYuan-Delivery": delivery.id,
        };
        // Signing key: the webhook's own secret, or by default the SiYuan API token,
        // which receivers holding that token (n8n-nodes-siyuan-webhooks) verify. Only the
        // HMAC travels, never the key.
        const key = subscription?.secret || await this.apiToken();
        if (key) headers["X-SiYuan-Signature"] = `sha256=${hex(hmacSha256(key, delivery.body))}`;
        let retry = false;
        try {
            // Through the kernel: works for n8n on a private network as well as on the Internet.
            const response = await this.api<{status: number; body: string;}>("/api/network/forwardProxy", {
                url: delivery.url,
                method: "POST",
                timeout: 15000,
                contentType: "application/json",
                headers: Object.entries(headers).map(([name, value]) => ({[name]: value})),
                // Base64, not "text": SiYuan 3.8.12 sends no body at all for "text" (an empty
                // Go switch case). Base64 is decoded and sent byte for byte: exactly what was signed.
                payload: base64(utf8(delivery.body)),
                payloadEncoding: "base64",
            });
            delivery.httpStatus = response.status;
            if (response.status >= 200 && response.status < 300) {
                delivery.status = "delivered";
                delivery.error = "";
            } else {
                delivery.error = `HTTP ${response.status}${response.body ? `: ${String(response.body).slice(0, 200)}` : ""}`;
                retry = response.status >= 500 || response.status === 408 || response.status === 429;
            }
        } catch (error) {
            delivery.error = error instanceof Error ? error.message : String(error);
            retry = true;
        }
        if (delivery.status !== "delivered") {
            const delay = RETRY_DELAYS[delivery.attempts - 1];
            if (retry && delay !== undefined && this.running && !delivery.test) {
                this.timers.setTimeout(() => void this.attempt(delivery), delay);
            } else {
                delivery.status = "failed";
            }
        }
        delivery.updatedAt = new Date(this.timers.now()).toISOString();
        this.scheduleLog();
    }

    /** SiYuan API token (Settings → About), cached one minute so that a new token is picked up. */
    private async apiToken(): Promise<string> {
        if (this.tokenCache && this.timers.now() - this.tokenCache.at < 60000) return this.tokenCache.value;
        const data = await this.api<{conf?: {api?: {token?: string;};}; api?: {token?: string;};}>("/api/system/getConf")
            .catch((): undefined => undefined);
        const value = data?.conf?.api?.token || data?.api?.token || "";
        this.tokenCache = {value, at: this.timers.now()};
        return value;
    }

    async test(subscriptionId: string, event?: EventType): Promise<Omit<Delivery, "body"> & {body: string;}> {
        const subscription = this.config.subscriptions.find(item => item.id === subscriptionId);
        if (!subscription) throw new Error("unknown subscription");
        if (!subscription.url) throw new Error("the subscription has no URL");
        const delivery = this.enqueue(subscription, sampleEvent(event || subscription.events[0] || "database.record.updated"), true);
        // Wait for the single test attempt to settle.
        for (let waited = 0; delivery.status === "pending" && waited < 20000; waited += 100) {
            await new Promise<void>(resolve => this.timers.setTimeout(resolve, 100));
        }
        return delivery;
    }

    async redeliver(id: string): Promise<Delivery | null> {
        const original = this.deliveries.find(item => item.id === id);
        const subscription = original && this.config.subscriptions.find(item => item.id === original.subscriptionId);
        if (!original || !subscription) return null;
        const payload = JSON.parse(original.body) as WebhookEvent;
        delete payload.deliveryId;
        delete payload.timestamp;
        delete payload.webhook;
        return this.enqueue(subscription, payload, original.test);
    }

    /* -------------------------------------------------------------------- log */

    private scheduleLog() {
        if (this.logTimer) return;
        this.logTimer = this.timers.setTimeout(() => {
            this.logTimer = null;
            void this.persistLog();
        }, 5000);
    }

    private async persistLog(): Promise<void> {
        await this.writeJSON("deliveries.json", this.deliveries).catch(error => this.fail(error));
    }

    private fail(error: unknown) {
        this.lastError = error instanceof Error ? error.message : String(error);
        void this.siyuan.logger.warn(this.lastError);
    }
}
