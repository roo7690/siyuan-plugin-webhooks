# SiYuan Webhooks

Plugin SiYuan léger qui transforme les changements de vos notes en **webhooks HTTP signés**, à destination de **n8n** (ou de tout autre point d’entrée HTTP). Il ne fait que détecter, filtrer et livrer : la logique (conditions, actions vers Atlas, Nextcloud, des API…) reste dans vos workflows n8n.

```
Noyau SiYuan ── transactions (documents, blocs, bases)
   └─ SiYuan Webhooks : détection · filtrage · livraison HTTP · réessais
        └─ n8n (nœud Webhook) : vos workflows
```

Le travail se fait dans la **partie noyau** du plugin (`kernel.js`) : les webhooks partent même quand aucune fenêtre SiYuan n’est ouverte, par exemple sur un serveur Docker.

**Version minimale : SiYuan 3.8.12.** Les plugins noyau y sont intégrés et actifs par défaut. Après l’installation ou une mise à jour, recharger le plugin (ou SiYuan) pour lancer sa partie noyau.

## Événements

| Événement | Quand | Contenu principal |
| --- | --- | --- |
| `document.created` | Nouvelle page | `documentId`, `notebookId`, `path`, `title` |
| `document.updated` | Blocs d’une page modifiés (après une pause de frappe) | `blockIds` |
| `document.renamed` / `document.moved` | Page renommée / déplacée | `title`, `path`, `previous` |
| `document.deleted` | Page supprimée | dernières valeurs connues |
| `block.created` / `block.updated` / `block.deleted` | Bloc ajouté, modifié, supprimé | `blockId`, `type`, `content`, `markdown`, `documentId` |
| `database.record.created` / `updated` / `deleted` | Ligne de base de données | `changes` (avant / après), `record` complet |

Exemple (`database.record.updated`) :

```json
{
  "event": "database.record.updated",
  "databaseId": "20260101000000-abcdefg",
  "databaseName": "Tasks",
  "recordId": "20260101000001-hijklmn",
  "documentId": "20260101000003-opqrstu",
  "blockId": "20260101000002-vwxyzab",
  "notebookId": "20260101000004-cdefghi",
  "path": "/Projects/Plan",
  "changes": {
    "Status": {"previous": "Draft", "current": "Published"}
  },
  "record": {"Name": "Launch", "Status": "Published", "Due": "2026-12-01T00:00:00.000Z"},
  "deliveryId": "mbx3k2-1f",
  "timestamp": "2026-11-27T12:00:00.000Z",
  "webhook": {"id": "…", "name": "n8n — tâches publiées"}
}
```

Les champs sont désignés par leur nom dans la base. Les champs calculés par SiYuan (créé, modifié, cumul, modèle) figurent dans `record` mais ne déclenchent pas de `changes`. Une ligne non liée à un bloc a `documentId` et `blockId` à `null`.

## Mise en place avec n8n

### Recommandé : les nodes n8n-nodes-siyuan-webhooks

Le paquet de nodes n8n **n8n-nodes-siyuan-webhooks** est fait pour ce plugin. Il est public :

* code source : [github.com/roo7690/n8n-nodes-siyuan-webhooks](https://github.com/roo7690/n8n-nodes-siyuan-webhooks) ;
* paquet npm : [npmjs.com/package/n8n-nodes-siyuan-webhooks](https://www.npmjs.com/package/n8n-nodes-siyuan-webhooks) ;
* installation dans n8n : *Paramètres → Community Nodes → Install*, puis `n8n-nodes-siyuan-webhooks`.

Il apporte :

* **SiYuan Webhooks Trigger** : démarre le workflow sur les événements du plugin et vérifie la signature. En mode automatique (credential *SiYuan API*), **activer le workflow crée le webhook dans le plugin** (URL n8n, événements, filtres, secret généré) et le désactiver le supprime : rien à copier ni à configurer dans SiYuan.
* **SiYuan Database** : agit en retour sur les bases par nom de champ (enregistrements) et gère les **options des champs sélection et multi-sélection** (ajout, couleur, renommage, description, suppression).

```
SiYuan Webhooks Trigger (database.record.updated, champ Status)
  → IF  $json.changes.Status.current == "Published"
  → SiYuan Database : Record › Update  { "Published at": "{{ $now }}" }
```

Pour le reste de l’API SiYuan (documents, blocs, tags, recherche, assets), le paquet communautaire **n8n-nodes-siyuan** (PsycoStea, non officiel) se combine avec ces nodes.

**Deux secrets, deux sens** : le *secret de signature* du webhook (plugin → n8n) prouve à n8n que l’événement vient de votre SiYuan ; le *jeton API de SiYuan* (credential *SiYuan API* dans n8n → SiYuan) permet à n8n d’appeler SiYuan. Ils ne sont pas interchangeables. En mode automatique, le nœud n8n génère et enregistre lui-même le secret de signature : vous n’avez que le jeton API à fournir.

### Sans ces nodes : nœud Webhook standard

1. Dans n8n, créer un workflow avec un nœud **Webhook** : méthode `POST`, puis copier l’**URL de production** et activer le workflow.
2. Dans SiYuan : bouton **Webhooks** de la barre supérieure (ou réglages du plugin) → **Ajouter un webhook** :
   * URL : l’URL de production n8n ;
   * secret de signature : généré automatiquement, à recopier dans n8n ;
   * événements et filtres (carnets, chemin, bases, champs).
3. **Tester** envoie un événement d’exemple (`"test": true`) ; l’onglet **Envois** montre chaque livraison, son code HTTP et son contenu, avec **Renvoyer**.

Chaque requête porte `X-SiYuan-Signature: sha256=<HMAC-SHA256 du corps>`, ainsi que `X-SiYuan-Event` et `X-SiYuan-Delivery`. Pour vérifier la signature, activer l’option **Raw Body** du nœud Webhook, puis ajouter un nœud **Code** (n8n auto-hébergé : `NODE_FUNCTION_ALLOW_BUILTIN=crypto`) :

```js
const crypto = require("crypto");
const item = $input.first();
const raw = Buffer.from(item.binary.data.data, "base64").toString("utf8");
const expected = "sha256=" + crypto.createHmac("sha256", $env.SIYUAN_WEBHOOK_SECRET).update(raw).digest("hex");
const received = item.json.headers["x-siyuan-signature"] || "";
if (received.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(received), Buffer.from(expected))) {
  throw new Error("Invalid SiYuan signature");
}
return [{json: JSON.parse(raw)}];
```

## Fiabilité

* Livraison par le noyau SiYuan (`/api/network/forwardProxy`) : un n8n sur réseau privé (Docker) comme sur Internet fonctionne.
* Réessais après 5 s, 30 s, 2 min et 10 min pour les erreurs réseau, `5xx`, `408` et `429` ; pas de réessai pour les autres `4xx`.
* Journal des 200 derniers envois, conservé dans `data/storage/petal/siyuan-plugin-webhooks/`.

## Détection et limites

* Blocs, renommages, déplacements et suppressions de pages : canal de diffusion du noyau, en temps réel. Si ce canal tombe, il est rouvert toutes les 10 s.
* Bases de données : écart entre deux états de chaque base surveillée, déclenché par le canal et vérifié périodiquement (5 s par défaut), donc fiable même sans canal.
* Créations de pages : vérification périodique de l’index.
* Les modifications rapides d’un même bloc sont regroupées (2 s de pause). Un bloc supprimé n’a que les dernières informations connues.
* Les changements faits pendant que SiYuan est arrêté ne sont pas rattrapés.

## Développement

```sh
pnpm install
pnpm test        # moteur, signature, partie noyau simulée
pnpm build       # dist/ + package.zip (index.js et kernel.js)
make push        # copie dans le conteneur SiYuan (voir Makefile)
```

### Publication sur la place de marché

Le bazaar lit un dépôt **public** nommé comme le plugin (`roo7690/siyuan-plugin-webhooks`) dont la dernière release contient `package.zip`. Les commandes passent par la CLI GitHub (`gh auth login` une fois) et ne créent aucun dépôt Git dans ce dossier : les sources sont copiées dans un clone temporaire.

```sh
make check                       # tests, build, exigences du bazaar (kernel.js dans package.zip…)
make update-repo MSG="…"         # met à jour le dépôt GitHub avec les sources actuelles, sans release
make release                     # dépôt public + release v<version> avec package.zip (notes : CHANGELOG.md)
make propose BAZAAR_CONFIRM=1    # PR vers siyuan-note/bazaar (attestations : scripts/bazaar-pr.md)
```

Pour une mise à jour, augmenter `version` dans `plugin.json` et `package.json`, ajouter une section au CHANGELOG, puis `make release` : le bazaar récupère la nouvelle release tout seul.
