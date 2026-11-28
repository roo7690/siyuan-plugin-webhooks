/**
 * Entry point of the kernel part. The SiYuan kernel runs this file as a classic
 * script, not an ES module: it must not export anything ("export" is a syntax error
 * there). The logic lives in webhooks.ts, which tests import.
 */
import {WebhooksKernel} from "./webhooks";

declare const setTimeout: (callback: () => void, ms: number) => unknown;
declare const clearTimeout: (handle: unknown) => void;

const plugin = new WebhooksKernel(siyuan, {setTimeout, clearTimeout, now: () => Date.now()});
siyuan.plugin.lifecycle.onload = () => plugin.load();
siyuan.plugin.lifecycle.onrunning = () => plugin.start();
siyuan.plugin.lifecycle.onunload = () => plugin.stop();
