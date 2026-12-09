/**
 * SiYuan Webhooks — window side: manage subscriptions and look at deliveries.
 * All detection and delivery happen in the kernel part (kernel.ts), reached through RPC.
 */
import {Dialog, fetchSyncPost, Plugin, showMessage} from "siyuan";
import {EVENT_TYPES, normalizeConfig, type EventType, type Subscription, type WebhooksConfig} from "./engine";
import type {Delivery} from "./webhooks";
import "./index.scss";

const KERNEL_RUNNING = 2;
const ICON = `<symbol id="iconWebhooks" viewBox="0 0 32 32">
<circle cx="16" cy="8" r="4" fill="none" stroke="currentColor" stroke-width="2"/>
<circle cx="7" cy="24" r="4" fill="none" stroke="currentColor" stroke-width="2"/>
<circle cx="25" cy="24" r="4" fill="none" stroke="currentColor" stroke-width="2"/>
<path d="M14 11.5 L9 20.5 M18 11.5 L23 20.5 M11 24 H21" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
</symbol>`;

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, char => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"})[char]!);
}

function newID(): string {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function randomSecret(): string {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export default class WebhooksPlugin extends Plugin {
    private config: WebhooksConfig = normalizeConfig({});

    onload() {
        this.addIcons(ICON);
        this.addCommand({
            langKey: "openWebhooks",
            hotkey: "",
            callback: () => void this.openManager(),
        });
    }

    onLayoutReady() {
        this.addTopBar({
            icon: "iconWebhooks",
            title: this.tr("webhooks"),
            position: "right",
            callback: () => void this.openManager(),
        });
    }

    openSetting() {
        void this.openManager();
    }

    private tr(key: string): string {
        const value = this.i18n[key];
        return typeof value === "string" ? value : key;
    }

    private kernelRunning(): boolean {
        return this.kernel?.state?.code === KERNEL_RUNNING;
    }

    private async call<T>(method: string, ...params: unknown[]): Promise<T> {
        if (!this.kernelRunning()) {
            // The state description carries the kernel's reason (e.g. a start error).
            const description = this.kernel?.state?.description;
            throw new Error(`${this.tr("kernelNotRunning")}${description ? ` (${description})` : ""}`);
        }
        return await this.kernel.rpc.call[method](...params as []) as T;
    }

    private report(error: unknown) {
        showMessage(`${this.tr("error")}: ${error instanceof Error ? error.message : String(error)}`, 6000, "error");
    }

    /* ---------------------------------------------------------------- manager */

    private async openManager(): Promise<void> {
        const dialog = new Dialog({
            title: this.tr("webhooks"),
            width: "min(860px, 94vw)",
            content: `<div class="b3-dialog__content webhooks">
                <div class="webhooks__status" data-status></div>
                <div class="webhooks__tabs">
                    <button class="b3-button b3-button--text" data-tab="subscriptions">${escapeHtml(this.tr("subscriptions"))}</button>
                    <button class="b3-button b3-button--outline" data-tab="deliveries">${escapeHtml(this.tr("deliveries"))}</button>
                    <span class="fn__flex-1"></span>
                    <button class="b3-button b3-button--text" data-add>${escapeHtml(this.tr("addWebhook"))}</button>
                </div>
                <div data-panel></div>
            </div>`,
        });
        const root = dialog.element;
        const panel = root.querySelector<HTMLElement>("[data-panel]")!;
        let tab = "subscriptions";
        const render = async () => {
            await this.renderStatus(root.querySelector("[data-status]")!);
            root.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach(button => {
                button.className = `b3-button ${button.dataset.tab === tab ? "b3-button--text" : "b3-button--outline"}`;
            });
            if (tab === "subscriptions") await this.renderSubscriptions(panel, render);
            else await this.renderDeliveries(panel);
        };
        root.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach(button => button.addEventListener("click", () => {
            tab = button.dataset.tab!;
            void render().catch(error => this.report(error));
        }));
        root.querySelector("[data-add]")!.addEventListener("click", () => this.openEditor(undefined, render));
        await render().catch(error => this.report(error));
    }

    private async renderStatus(element: HTMLElement): Promise<void> {
        if (!this.kernelRunning()) {
            element.className = "webhooks__status webhooks__status--error";
            element.textContent = `${this.tr("kernelNotRunning")} (${this.kernel?.state?.description || "—"})`;
            return;
        }
        const status = await this.call<{socket: string; active: number; pending: number; databases: number; lastEventAt: string | null; lastError: string;}>("status");
        element.className = `webhooks__status${status.socket === "connected" ? "" : " webhooks__status--warning"}`;
        element.textContent = [
            `${this.tr("channel")}: ${this.tr(`socket_${status.socket}`)}`,
            `${this.tr("activeWebhooks")}: ${status.active}`,
            `${this.tr("watchedDatabases")}: ${status.databases}`,
            status.pending ? `${this.tr("pendingDeliveries")}: ${status.pending}` : "",
            status.lastEventAt ? `${this.tr("lastEvent")}: ${new Date(status.lastEventAt).toLocaleString()}` : "",
            status.lastError ? `${this.tr("lastError")}: ${status.lastError}` : "",
        ].filter(Boolean).join(" · ");
    }

    private async renderSubscriptions(panel: HTMLElement, refresh: () => Promise<void>): Promise<void> {
        this.config = normalizeConfig(await this.call("getConfig"));
        panel.innerHTML = "";
        if (!this.config.subscriptions.length) {
            panel.innerHTML = `<div class="webhooks__empty">${escapeHtml(this.tr("noWebhooks"))}</div>`;
            return;
        }
        const list = document.createElement("ul");
        list.className = "b3-list b3-list--background webhooks__list";
        for (const subscription of this.config.subscriptions) {
            const item = document.createElement("li");
            item.className = "b3-list-item webhooks__item";
            item.innerHTML = `<input type="checkbox" class="b3-switch" ${subscription.enabled ? "checked" : ""} aria-label="${escapeHtml(this.tr("enabled"))}">
                <span class="b3-list-item__text"><strong>${escapeHtml(subscription.name || subscription.url || this.tr("untitled"))}</strong>
                    ${subscription.id.startsWith("n8n-") ? `<span class="webhooks__badge" title="${escapeHtml(this.tr("managedByN8nHint"))}">n8n</span>` : ""}
                    <span class="webhooks__meta">${escapeHtml(subscription.url)} · ${subscription.events.length} ${escapeHtml(this.tr("eventsCount"))}${subscription.secret ? " · HMAC" : ""}</span></span>
                <button class="b3-button b3-button--outline" data-test>${escapeHtml(this.tr("test"))}</button>
                <span class="b3-list-item__action" data-edit aria-label="${escapeHtml(this.tr("edit"))}"><svg><use xlink:href="#iconEdit"></use></svg></span>
                <span class="b3-list-item__action" data-delete aria-label="${escapeHtml(this.tr("delete"))}"><svg><use xlink:href="#iconTrashcan"></use></svg></span>`;
            // Apply a change to the CURRENT configuration: n8n may have added or removed
            // webhooks since this window opened, and a stale list would erase them.
            const save = async (change: (subscriptions: Subscription[]) => Subscription[]) => {
                const current = normalizeConfig(await this.call("getConfig"));
                this.config = await this.call<WebhooksConfig>("saveConfig", {...current, subscriptions: change(current.subscriptions)});
                await refresh();
            };
            item.querySelector<HTMLInputElement>("input")!.addEventListener("change", event => {
                const enabled = (event.target as HTMLInputElement).checked;
                void save(subscriptions => subscriptions.map(item => item.id === subscription.id ? {...item, enabled} : item)).catch(error => this.report(error));
            });
            item.querySelector("[data-edit]")!.addEventListener("click", () => this.openEditor(subscription, refresh));
            item.querySelector("[data-delete]")!.addEventListener("click", () => {
                if (!window.confirm(this.tr("confirmDelete").replace("{name}", subscription.name || subscription.url))) return;
                void save(subscriptions => subscriptions.filter(item => item.id !== subscription.id)).catch(error => this.report(error));
            });
            item.querySelector<HTMLButtonElement>("[data-test]")!.addEventListener("click", event => {
                const button = event.currentTarget as HTMLButtonElement;
                button.disabled = true;
                void this.call<Delivery>("test", subscription.id).then(delivery => {
                    showMessage(delivery.status === "delivered" ?
                        `${this.tr("testDelivered")} (HTTP ${delivery.httpStatus})` :
                        `${this.tr("testFailed")}: ${delivery.error}`, 6000, delivery.status === "delivered" ? "info" : "error");
                }, error => this.report(error)).finally(() => {
                    button.disabled = false;
                    void refresh();
                });
            });
            list.append(item);
        }
        panel.append(list);
    }

    private async renderDeliveries(panel: HTMLElement): Promise<void> {
        const deliveries = await this.call<Delivery[]>("deliveries");
        panel.innerHTML = "";
        if (!deliveries.length) {
            panel.innerHTML = `<div class="webhooks__empty">${escapeHtml(this.tr("noDeliveries"))}</div>`;
            return;
        }
        const table = document.createElement("div");
        table.className = "webhooks__deliveries";
        table.innerHTML = `<div class="webhooks__row webhooks__row--head">
            <span>${escapeHtml(this.tr("time"))}</span><span>${escapeHtml(this.tr("event"))}</span>
            <span>${escapeHtml(this.tr("webhook"))}</span><span>${escapeHtml(this.tr("result"))}</span></div>`;
        for (const delivery of deliveries) {
            const row = document.createElement("button");
            row.className = `webhooks__row webhooks__row--${delivery.status}`;
            row.innerHTML = `<span>${escapeHtml(new Date(delivery.createdAt).toLocaleString())}</span>
                <span><code>${escapeHtml(delivery.event)}</code>${delivery.test ? ` <em>${escapeHtml(this.tr("testBadge"))}</em>` : ""}</span>
                <span>${escapeHtml(delivery.subscriptionName || delivery.url)}</span>
                <span>${escapeHtml(this.tr(`status_${delivery.status}`))}${delivery.httpStatus ? ` · ${delivery.httpStatus}` : ""} · ${delivery.attempts}×
                    ${delivery.error ? `<small>${escapeHtml(delivery.error)}</small>` : ""}</span>`;
            row.addEventListener("click", () => void this.openDelivery(delivery.id).catch(error => this.report(error)));
            table.append(row);
        }
        panel.append(table);
    }

    private async openDelivery(id: string): Promise<void> {
        const delivery = await this.call<Delivery | null>("delivery", id);
        if (!delivery) return;
        let body = delivery.body;
        try {
            body = JSON.stringify(JSON.parse(body), null, 2);
        } catch {
            // Shown as stored.
        }
        const dialog = new Dialog({
            title: delivery.event,
            width: "min(720px, 92vw)",
            content: `<div class="b3-dialog__content">
                <p class="webhooks__meta">${escapeHtml(delivery.url)} · ${escapeHtml(this.tr(`status_${delivery.status}`))} · ${delivery.attempts}×${delivery.error ? ` · ${escapeHtml(delivery.error)}` : ""}</p>
                <pre class="webhooks__payload">${escapeHtml(body)}</pre>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-close>${escapeHtml(this.tr("close"))}</button>
                <div class="fn__space"></div>
                <button class="b3-button b3-button--text" data-redeliver>${escapeHtml(this.tr("redeliver"))}</button>
            </div>`,
        });
        dialog.element.querySelector("[data-close]")!.addEventListener("click", () => dialog.destroy());
        dialog.element.querySelector("[data-redeliver]")!.addEventListener("click", () => {
            void this.call("redeliver", id).then(() => {
                showMessage(this.tr("redelivered"));
                dialog.destroy();
            }, error => this.report(error));
        });
    }

    /* ----------------------------------------------------------------- editor */

    private async databaseChoices(): Promise<Array<{id: string; name: string; path: string;}>> {
        const response = await fetchSyncPost("/api/query/sql", {
            stmt: "SELECT root_id, hpath, markdown FROM blocks WHERE type = 'av' ORDER BY updated DESC LIMIT 512",
        });
        const found = new Map<string, {id: string; name: string; path: string;}>();
        for (const row of (response.data || []) as Array<{hpath: string; markdown: string;}>) {
            const id = /data-av-id="([^"]+)"/.exec(row.markdown || "")?.[1];
            if (id && !found.has(id)) found.set(id, {id, name: "", path: row.hpath});
        }
        await Promise.all([...found.values()].map(async database => {
            const av = await fetchSyncPost("/api/av/getAttributeView", {id: database.id});
            database.name = (av.data as {av?: {name?: string;};})?.av?.name || database.path.split("/").pop() || database.id;
        }));
        return [...found.values()].sort((left, right) => left.name.localeCompare(right.name));
    }

    private async notebookChoices(): Promise<Array<{id: string; name: string;}>> {
        const response = await fetchSyncPost("/api/notebook/lsNotebooks", {});
        return ((response.data as {notebooks?: Array<{id: string; name: string;}>;})?.notebooks || []).map((notebook: {id: string; name: string;}) => ({id: notebook.id, name: notebook.name}));
    }

    private openEditor(existing: Subscription | undefined, refresh: () => Promise<void>) {
        const subscription: Subscription = existing ? JSON.parse(JSON.stringify(existing)) : {
            // Empty secret: signed with the SiYuan API token (what the n8n nodes verify).
            id: newID(), name: "", enabled: true, url: "", secret: "", headers: {},
            events: ["database.record.updated"], notebooks: [], pathPrefix: "", databases: [], fields: [],
        };
        const groups: Array<[string, EventType[]]> = [
            ["documents", EVENT_TYPES.filter(event => event.startsWith("document."))],
            ["blocks", EVENT_TYPES.filter(event => event.startsWith("block."))],
            ["databases", EVENT_TYPES.filter(event => event.startsWith("database."))],
        ];
        const dialog = new Dialog({
            title: this.tr(existing ? "editWebhook" : "addWebhook"),
            width: "min(680px, 94vw)",
            content: `<div class="b3-dialog__content webhooks__form">
                <label>${escapeHtml(this.tr("name"))}<input class="b3-text-field fn__block" data-name placeholder="n8n — Published tasks"></label>
                <label>${escapeHtml(this.tr("url"))}<input class="b3-text-field fn__block" data-url placeholder="https://n8n.example.com/webhook/…"></label>
                <label>${escapeHtml(this.tr("secret"))}
                    <span class="webhooks__inline"><input class="b3-text-field fn__flex-1" data-secret placeholder="${escapeHtml(this.tr("secretPlaceholder"))}">
                    <button class="b3-button b3-button--outline" data-generate>${escapeHtml(this.tr("generate"))}</button></span>
                    <small>${escapeHtml(this.tr("secretHint"))}</small></label>
                <label>${escapeHtml(this.tr("headers"))}<textarea class="b3-text-field fn__block" rows="2" data-headers placeholder="Authorization: Bearer …"></textarea></label>
                <fieldset><legend>${escapeHtml(this.tr("events"))}</legend>
                    ${groups.map(([group, events]) => `<div class="webhooks__events"><strong>${escapeHtml(this.tr(group))}</strong>
                        ${events.map(event => `<label class="webhooks__check"><input type="checkbox" value="${event}"${subscription.events.includes(event) ? " checked" : ""}> <code>${event}</code></label>`).join("")}</div>`).join("")}
                </fieldset>
                <fieldset><legend>${escapeHtml(this.tr("filters"))}</legend>
                    <div class="webhooks__filter"><strong>${escapeHtml(this.tr("notebooks"))}</strong><div class="webhooks__choices" data-notebooks>${escapeHtml(this.tr("loadingChoices"))}</div></div>
                    <label>${escapeHtml(this.tr("pathPrefix"))}<input class="b3-text-field fn__block" data-path placeholder="/Projects"></label>
                    <div class="webhooks__filter"><strong>${escapeHtml(this.tr("databasesFilter"))}</strong><div class="webhooks__choices" data-databases>${escapeHtml(this.tr("loadingChoices"))}</div></div>
                    <label>${escapeHtml(this.tr("fields"))}<input class="b3-text-field fn__block" data-fields placeholder="Status, Owner"><small>${escapeHtml(this.tr("fieldsHint"))}</small></label>
                    <small>${escapeHtml(this.tr("filtersHint"))}</small>
                </fieldset>
                <p class="webhooks__error" role="alert"></p>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-cancel>${escapeHtml(this.tr("cancel"))}</button>
                <div class="fn__space"></div>
                <button class="b3-button b3-button--text" data-save>${escapeHtml(this.tr("save"))}</button>
            </div>`,
        });
        const root = dialog.element;
        const field = <T extends HTMLElement>(name: string) => root.querySelector<T>(`[data-${name}]`)!;
        field<HTMLInputElement>("name").value = subscription.name;
        field<HTMLInputElement>("url").value = subscription.url;
        field<HTMLInputElement>("secret").value = subscription.secret;
        field<HTMLTextAreaElement>("headers").value = Object.entries(subscription.headers).map(([name, value]) => `${name}: ${value}`).join("\n");
        field<HTMLInputElement>("path").value = subscription.pathPrefix;
        field<HTMLInputElement>("fields").value = subscription.fields.join(", ");
        field("generate").addEventListener("click", () => {
            field<HTMLInputElement>("secret").value = randomSecret();
        });
        // Checkbox list with an explicit "All" box: an empty selection means every item.
        const fill = (container: HTMLElement, allLabel: string, options: Array<{id: string; label: string;}>, selected: string[]) => {
            // Keep selections that no longer exist (closed notebook, database without page).
            const known = new Set(options.map(option => option.id));
            for (const id of selected) if (!known.has(id)) options.push({id, label: id});
            container.innerHTML = `<label class="webhooks__choice webhooks__choice--all"><input type="checkbox" data-all${selected.length ? "" : " checked"}> ${escapeHtml(allLabel)}</label>` +
                options.map(option => `<label class="webhooks__choice"><input type="checkbox" value="${escapeHtml(option.id)}"${selected.includes(option.id) ? " checked" : ""}> ${escapeHtml(option.label)}</label>`).join("");
            const all = container.querySelector<HTMLInputElement>("[data-all]")!;
            const items = Array.from(container.querySelectorAll<HTMLInputElement>("input[value]"));
            all.addEventListener("change", () => {
                if (all.checked) for (const item of items) item.checked = false;
                else if (!items.some(item => item.checked)) all.checked = true;
            });
            for (const item of items) {
                item.addEventListener("change", () => {
                    all.checked = !items.some(other => other.checked);
                });
            }
        };
        void this.notebookChoices().then(notebooks => fill(field("notebooks"), this.tr("allNotebooks"), notebooks.map(item => ({id: item.id, label: item.name})), subscription.notebooks));
        void this.databaseChoices().then(databases => fill(field("databases"), this.tr("allDatabases"), databases.map(item => ({id: item.id, label: `${item.name} — ${item.path}`})), subscription.databases));
        field("cancel").addEventListener("click", () => dialog.destroy());
        field<HTMLButtonElement>("save").addEventListener("click", async () => {
            const errorElement = root.querySelector<HTMLElement>(".webhooks__error")!;
            errorElement.textContent = "";
            const url = field<HTMLInputElement>("url").value.trim();
            if (!/^https?:\/\/\S+$/.test(url)) {
                errorElement.textContent = this.tr("invalidUrl");
                return;
            }
            const headers: Record<string, string> = {};
            for (const line of field<HTMLTextAreaElement>("headers").value.split("\n")) {
                const match = /^\s*([A-Za-z0-9-]+)\s*:\s*(.*)$/.exec(line);
                if (match) headers[match[1]] = match[2].trim();
                else if (line.trim()) {
                    errorElement.textContent = `${this.tr("invalidHeader")}: ${line}`;
                    return;
                }
            }
            const events = Array.from(root.querySelectorAll<HTMLInputElement>(".webhooks__check input:checked")).map(input => input.value as EventType);
            if (!events.length) {
                errorElement.textContent = this.tr("noEventSelected");
                return;
            }
            // Still loading, or "All": keep the stored selection / select nothing.
            const selected = (container: HTMLElement, current: string[]) => container.querySelector("[data-all]") ?
                Array.from(container.querySelectorAll<HTMLInputElement>("input[value]:checked")).map(input => input.value) : current;
            const next: Subscription = {
                ...subscription,
                name: field<HTMLInputElement>("name").value.trim(),
                url,
                secret: field<HTMLInputElement>("secret").value.trim(),
                headers,
                events,
                notebooks: selected(field("notebooks"), subscription.notebooks),
                pathPrefix: field<HTMLInputElement>("path").value.trim(),
                databases: selected(field("databases"), subscription.databases),
                fields: field<HTMLInputElement>("fields").value.split(",").map(item => item.trim()).filter(Boolean),
            };
            try {
                const current = normalizeConfig(await this.call("getConfig"));
                const subscriptions = current.subscriptions.some(item => item.id === next.id) ?
                    current.subscriptions.map(item => item.id === next.id ? next : item) :
                    [...current.subscriptions, next];
                this.config = await this.call<WebhooksConfig>("saveConfig", {...current, subscriptions});
                dialog.destroy();
                await refresh();
            } catch (error) {
                errorElement.textContent = error instanceof Error ? error.message : String(error);
            }
        });
        field<HTMLInputElement>("name").focus();
    }
}
