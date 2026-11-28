# Changelog

## 0.1.0

* Kernel plugin: document, block and database changes detected without any open window.
* Events: `document.created|updated|renamed|moved|deleted`, `block.created|updated|deleted`, `database.record.created|updated|deleted` with previous/current values.
* Per-webhook filters: events, notebooks, path prefix, databases, changed fields.
* Delivery through the SiYuan kernel with HMAC-SHA256 signature, retries with backoff, delivery log, test and redelivery.
