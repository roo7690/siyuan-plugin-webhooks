# Changelog

## 0.2.0

* Signing: an empty secret (now the default) signs with the SiYuan API token, which the n8n nodes `n8n-nodes-siyuan-webhooks` verify; only the HMAC is sent, never the key.
* Fix: request bodies were empty with SiYuan 3.8.12 (`forwardProxy` text payload); bodies are now sent as base64, byte for byte what was signed.
* Fix: the kernel connection answers SiYuan's pings (sessions were closed about every minute) and reconnects after 3 s.
* Configuration moved to `data/storage/siyuan-plugin-webhooks/` (synchronized) and the delivery log to `temp/` (local), migrated automatically: writes no longer reload the window part and close open dialogs.
* Filters: *All notebooks* and *All databases*.
* Webhooks created by the n8n trigger show an *n8n* badge; editing the list no longer erases webhooks n8n added or removed meanwhile.

## 0.1.0

* Kernel plugin: document, block and database changes detected without any open window.
* Events: `document.created|updated|renamed|moved|deleted`, `block.created|updated|deleted`, `database.record.created|updated|deleted` with previous/current values.
* Per-webhook filters: events, notebooks, path prefix, databases, changed fields.
* Delivery through the SiYuan kernel with HMAC-SHA256 signature, retries with backoff, delivery log, test and redelivery.
