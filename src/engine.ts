/**
 * Pure logic of SiYuan Webhooks, shared by the kernel (detection, delivery) and the UI:
 * events, subscription filters, database snapshots and diffs, payloads, configuration.
 * No SiYuan API here, so everything is unit-testable.
 */

export const EVENT_TYPES = [
    "document.created",
    "document.updated",
    "document.renamed",
    "document.moved",
    "document.deleted",
    "block.created",
    "block.updated",
    "block.deleted",
    "database.record.created",
    "database.record.updated",
    "database.record.deleted",
] as const;
export type EventType = typeof EVENT_TYPES[number];

export interface Subscription {
    id: string;
    name: string;
    enabled: boolean;
    url: string;
    /** HMAC-SHA256 key of the "X-SiYuan-Signature" header (empty: unsigned). */
    secret: string;
    headers: Record<string, string>;
    events: EventType[];
    /** Filters; an empty list means "any". */
    notebooks: string[];
    /** Human-readable path prefix of the document, e.g. "/Projects". */
    pathPrefix: string;
    databases: string[];
    /** Database updates fire only when one of these fields changed. */
    fields: string[];
}

export interface WebhooksConfig {
    version: 1;
    /** Seconds between database checks and document-creation checks. */
    pollSeconds: number;
    subscriptions: Subscription[];
}

export const DEFAULT_CONFIG: WebhooksConfig = {version: 1, pollSeconds: 5, subscriptions: []};

export type FieldValue = string | number | boolean | null | string[] | {start: string; end: string | null;};
export type RecordValues = Record<string, FieldValue>;

export interface FieldChange {
    previous: FieldValue;
    current: FieldValue;
}

/** A detected event, before delivery metadata is added. */
export interface WebhookEvent {
    event: EventType;
    notebookId?: string | null;
    documentId?: string | null;
    path?: string | null;
    [key: string]: unknown;
}

/** What is sent: the event plus delivery metadata. */
export type WebhookPayload = WebhookEvent & {
    deliveryId: string;
    timestamp: string;
    webhook: {id: string; name: string;};
    test?: true;
};

/* -------------------------------------------------------------------- filters */

export function matches(subscription: Subscription, event: WebhookEvent): boolean {
    if (!subscription.enabled || !subscription.url || !subscription.events.includes(event.event)) return false;
    if (subscription.notebooks.length && !subscription.notebooks.includes(String(event.notebookId || ""))) return false;
    if (subscription.pathPrefix) {
        const prefix = subscription.pathPrefix.replace(/\/+$/, "");
        const path = String(event.path || "");
        if (path !== prefix && !path.startsWith(`${prefix}/`)) return false;
    }
    if (event.event.startsWith("database.")) {
        if (subscription.databases.length && !subscription.databases.includes(String(event.databaseId))) return false;
        if (event.event === "database.record.updated" && subscription.fields.length) {
            const changes = (event.changes || {}) as Record<string, FieldChange>;
            if (!subscription.fields.some(field => field in changes)) return false;
        }
    }
    return true;
}

export function buildPayload(event: WebhookEvent, subscription: Subscription, delivery: {deliveryId: string; timestamp: string; test?: boolean;}): WebhookPayload {
    return {
        ...event,
        deliveryId: delivery.deliveryId,
        timestamp: delivery.timestamp,
        webhook: {id: subscription.id, name: subscription.name},
        ...(delivery.test ? {test: true as const} : {}),
    };
}

/* ------------------------------------------------------------ block operations */

export interface Operation {
    action: string;
    id?: string;
    avID?: string;
    data?: unknown;
}

/** Block events of kernel transactions: one entry per block, last action wins. */
export function blockChanges(transactions: unknown): Map<string, "created" | "updated" | "deleted"> {
    const changes = new Map<string, "created" | "updated" | "deleted">();
    for (const transaction of Array.isArray(transactions) ? transactions : []) {
        for (const operation of (transaction?.doOperations || []) as Operation[]) {
            if (!operation || typeof operation.id !== "string" || !operation.id) continue;
            const previous = changes.get(operation.id);
            switch (operation.action) {
                case "insert":
                case "append":
                case "prependInsert":
                case "appendInsert":
                    changes.set(operation.id, "created");
                    break;
                case "update":
                case "move":
                case "foldHeading":
                case "unfoldHeading":
                case "updateAttrs":
                    // An update right after an insert stays a creation.
                    if (previous !== "created") changes.set(operation.id, "updated");
                    break;
                case "delete":
                    if (previous === "created") changes.delete(operation.id);
                    else changes.set(operation.id, "deleted");
                    break;
            }
        }
    }
    return changes;
}

/** Databases touched by kernel transactions (attribute-view operations). */
export function databaseIDs(transactions: unknown): Set<string> {
    const ids = new Set<string>();
    for (const transaction of Array.isArray(transactions) ? transactions : []) {
        for (const operation of [...(transaction?.doOperations || []), ...(transaction?.undoOperations || [])] as Operation[]) {
            if (operation && typeof operation.avID === "string" && operation.avID) ids.add(operation.avID);
            const data = typeof operation?.data === "string" ? operation.data : "";
            for (const match of data.matchAll(/data-av-id="([^"]+)"/g)) ids.add(match[1]);
        }
    }
    return ids;
}

/* --------------------------------------------------------- database snapshots */

export interface DatabaseSnapshot {
    id: string;
    name: string;
    fieldTypes: Record<string, string>;
    /** Record ID -> field name -> value. */
    records: Record<string, RecordValues>;
}

/** Values maintained by SiYuan itself: kept in records, never reported as changes. */
const AUTOMATIC_TYPES = new Set(["created", "updated", "lineNumber", "rollup", "template"]);

function iso(milliseconds: unknown): string | null {
    return typeof milliseconds === "number" && milliseconds > 0 ? new Date(milliseconds).toISOString() : null;
}

function emptyValue(type: string): FieldValue {
    if (type === "checkbox") return false;
    if (["mSelect", "mAsset", "relation"].includes(type)) return [];
    if (["block", "text", "url", "email", "phone"].includes(type)) return "";
    return null;
}

/** A SiYuan attribute-view value as plain JSON. */
export function normalizeValue(type: string, value: Record<string, any> | undefined): FieldValue {
    if (!value) return emptyValue(type);
    switch (type) {
        case "block":
            return value.block?.content ?? "";
        case "text":
        case "url":
        case "email":
        case "phone":
            return value[type]?.content ?? "";
        case "number":
            return value.number?.isNotEmpty ? value.number.content : null;
        case "checkbox":
            return Boolean(value.checkbox?.checked);
        case "select":
            return value.mSelect?.[0]?.content ?? null;
        case "mSelect":
            return (value.mSelect || []).map((option: {content: string;}) => option.content);
        case "date":
            if (!value.date?.isNotEmpty) return null;
            return value.date.hasEndDate && value.date.isNotEmpty2 ?
                {start: iso(value.date.content)!, end: iso(value.date.content2)} :
                iso(value.date.content);
        case "created":
        case "updated":
            return iso(value[type]?.content);
        case "mAsset":
            return (value.mAsset || []).map((asset: {content: string;}) => asset.content);
        case "relation":
            return value.relation?.blockIDs || [];
        default: {
            const raw = value[type];
            if (raw && typeof raw === "object" && "content" in raw) return raw.content ?? null;
            return raw === undefined ? null : JSON.parse(JSON.stringify(raw));
        }
    }
}

type AttributeView = {id: string; name?: string; keyValues: Array<{key: {id: string; name: string; type: string;}; values?: Array<Record<string, any>>;}>;};

/** Snapshot of /api/av/getAttributeView. Records are keyed by field name. */
export function snapshotDatabase(av: AttributeView): DatabaseSnapshot {
    const names = new Map<string, string>();
    const used = new Set<string>();
    const fieldTypes: Record<string, string> = {};
    const rowIDs = new Set<string>();
    for (const {key, values} of av.keyValues) {
        // Duplicate field names (allowed by SiYuan) get a suffix so no value is lost.
        let name = key.name || key.id;
        if (used.has(name)) name = `${name} (${key.id})`;
        used.add(name);
        names.set(key.id, name);
        fieldTypes[name] = key.type;
        for (const value of values || []) if (value.blockID) rowIDs.add(value.blockID);
    }
    const records: Record<string, RecordValues> = {};
    for (const rowID of rowIDs) records[rowID] = {};
    for (const {key, values} of av.keyValues) {
        const byRow = new Map((values || []).map(value => [value.blockID, value]));
        for (const rowID of rowIDs) records[rowID][names.get(key.id)!] = normalizeValue(key.type, byRow.get(rowID));
    }
    return {id: av.id, name: av.name || "", fieldTypes, records};
}

function isEmpty(value: FieldValue | undefined): boolean {
    return value === null || value === undefined || value === "" || value === false || (Array.isArray(value) && !value.length);
}

/** Record events between two snapshots of the same database. */
export function diffSnapshots(previous: DatabaseSnapshot | undefined, current: DatabaseSnapshot): WebhookEvent[] {
    if (!previous) return [];
    const automatic = new Set(Object.entries(current.fieldTypes).filter(([, type]) => AUTOMATIC_TYPES.has(type)).map(([name]) => name));
    const events: WebhookEvent[] = [];
    const base = {databaseId: current.id, databaseName: current.name};
    for (const [recordId, record] of Object.entries(current.records)) {
        const before = previous.records[recordId];
        const changes: Record<string, FieldChange> = {};
        for (const [name, value] of Object.entries(record)) {
            if (automatic.has(name)) continue;
            const old = before ? before[name] ?? null : null;
            if (before ? JSON.stringify(old) !== JSON.stringify(value) : !isEmpty(value)) {
                changes[name] = {previous: old, current: value};
            }
        }
        if (!before) events.push({event: "database.record.created", ...base, recordId, changes, record});
        else if (Object.keys(changes).length) events.push({event: "database.record.updated", ...base, recordId, changes, record});
    }
    for (const [recordId, before] of Object.entries(previous.records)) {
        if (current.records[recordId]) continue;
        const changes: Record<string, FieldChange> = {};
        for (const [name, value] of Object.entries(before)) {
            if (!automatic.has(name) && !isEmpty(value)) changes[name] = {previous: value, current: null};
        }
        events.push({event: "database.record.deleted", ...base, recordId, changes, record: before});
    }
    return events;
}

/* ---------------------------------------------------------------- test event */

export function sampleEvent(event: EventType): WebhookEvent {
    const document = {notebookId: "20260101000000-notebook", documentId: "20260101000000-document", path: "/Projects/Example"};
    if (event.startsWith("database.")) {
        return {
            event, databaseId: "20260101000000-database", databaseName: "Tasks", recordId: "20260101000000-record",
            documentId: null, notebookId: null, path: null,
            changes: {Status: {previous: "Draft", current: "Published"}},
            record: {Name: "Example", Status: "Published"},
        };
    }
    if (event.startsWith("block.")) {
        return {event, ...document, blockId: "20260101000000-block", type: "p", content: "Example paragraph"};
    }
    return {event, ...document, title: "Example", previous: event === "document.renamed" ? {title: "Old title"} : undefined};
}

/* -------------------------------------------------------------------- config */

function strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : [];
}

export function normalizeConfig(value: unknown): WebhooksConfig {
    const config = value && typeof value === "object" ? value as Partial<WebhooksConfig> : {};
    const list = Array.isArray(config.subscriptions) ? config.subscriptions : [];
    return {
        version: 1,
        pollSeconds: Math.min(300, Math.max(2, Number(config.pollSeconds) || DEFAULT_CONFIG.pollSeconds)),
        subscriptions: list.filter(item => item && typeof item.id === "string").map(item => ({
            id: item.id,
            name: typeof item.name === "string" ? item.name : "",
            enabled: item.enabled !== false,
            url: typeof item.url === "string" ? item.url.trim() : "",
            secret: typeof item.secret === "string" ? item.secret : "",
            headers: Object.fromEntries(Object.entries(item.headers || {})
                .filter(([name, header]) => /^[A-Za-z0-9-]+$/.test(name) && typeof header === "string")) as Record<string, string>,
            events: strings(item.events).filter((event): event is EventType => (EVENT_TYPES as readonly string[]).includes(event)),
            notebooks: strings(item.notebooks),
            pathPrefix: typeof item.pathPrefix === "string" ? item.pathPrefix.trim() : "",
            databases: strings(item.databases),
            fields: strings(item.fields),
        })),
    };
}

/** What the kernel has to watch for a configuration. */
export function needs(config: WebhooksConfig): {documents: boolean; blocks: boolean; databases: Set<string> | "all" | null;} {
    let documents = false;
    let blocks = false;
    let databases: Set<string> | "all" | null = null;
    for (const subscription of config.subscriptions) {
        if (!subscription.enabled || !subscription.url) continue;
        if (subscription.events.some(event => event.startsWith("document."))) documents = true;
        if (subscription.events.some(event => event.startsWith("block.") || event === "document.updated")) blocks = true;
        if (subscription.events.some(event => event.startsWith("database."))) {
            if (!subscription.databases.length) databases = "all";
            else if (databases !== "all") {
                databases = databases || new Set();
                for (const id of subscription.databases) databases.add(id);
            }
        }
    }
    return {documents, blocks, databases};
}
