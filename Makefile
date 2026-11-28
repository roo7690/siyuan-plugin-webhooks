SIYUAN_CONTAINER ?= siyuan-ukyanymnfx8karf7ijnlvs6m
SIYUAN_WORKSPACE ?= /siyuan/workspace
SIYUAN_PLUGIN_NAME := siyuan-plugin-webhooks
DOCKER_CONTEXT ?= server
DOCKER = docker $(if $(DOCKER_CONTEXT),--context '$(DOCKER_CONTEXT)')

# Bazaar publication (GitHub CLI). The bazaar reads a public repository named like the
# plugin, with plugin.json at its root and a latest release holding package.zip.
GH_OWNER ?= roo7690
PLUGIN_REPO ?= $(GH_OWNER)/$(SIYUAN_PLUGIN_NAME)
BAZAAR_REPO ?= siyuan-note/bazaar
BAZAAR_FORK ?= $(GH_OWNER)/bazaar
VERSION := $(shell node -p "require('./plugin.json').version")
TAG := v$(VERSION)
# Commit message of the GitHub sync: make update-repo MSG="Fix the dock"
MSG ?= $(SIYUAN_PLUGIN_NAME) $(VERSION)
# Plugin sources mirrored to $(PLUGIN_REPO); build outputs are left out.
SYNC_EXCLUDES := --exclude=.git --exclude=node_modules --exclude=dist --exclude=package.zip \
	--exclude=/index.js --exclude=/index.css --exclude=/kernel.js --exclude=/i18n/ --exclude=.eslintcache

.PHONY: update-repo build test push check gh-auth publish-repo release propose publish

build:
	pnpm build

test:
	pnpm test

## Copy the built plugin (window and kernel parts) into the SiYuan container.
push:
	@test -n "$(SIYUAN_CONTAINER)" || { echo "Set SIYUAN_CONTAINER to the target Docker container name or ID."; exit 2; }
	@test "$$($(DOCKER) inspect --format='{{.State.Running}}' "$(SIYUAN_CONTAINER)")" = true || { echo "Container $(SIYUAN_CONTAINER) is not running."; exit 1; }
	$(MAKE) build
	@$(DOCKER) exec "$(SIYUAN_CONTAINER)" mkdir -p "$(SIYUAN_WORKSPACE)/data/plugins/$(SIYUAN_PLUGIN_NAME)"
	@$(DOCKER) cp dist/. "$(SIYUAN_CONTAINER):$(SIYUAN_WORKSPACE)/data/plugins/$(SIYUAN_PLUGIN_NAME)/"
	@echo "Pushed $(SIYUAN_PLUGIN_NAME). Reload the plugin (or restart SiYuan) to start its kernel part."

## Test, build, then check the bazaar requirements (names, versions, icon size, package.zip with kernel.js).
check: test build
	node scripts/check-bazaar.mjs $(PLUGIN_REPO)

gh-auth:
	@command -v gh >/dev/null || { echo "Install the GitHub CLI: https://cli.github.com"; exit 1; }
	@# "gh auth status" exits 0 without any login on some gh versions: ask GitHub who we are.
	@gh api user --jq .login >/dev/null 2>&1 || { echo "gh is not logged in to GitHub: run 'gh auth login'."; exit 1; }

## Mirror the plugin sources to the public repository $(PLUGIN_REPO) (a temporary clone, nothing in this folder).
publish-repo: gh-auth check
	@gh repo view $(PLUGIN_REPO) >/dev/null 2>&1 || { \
		echo "Creating the public repository $(PLUGIN_REPO)"; \
		gh repo create $(PLUGIN_REPO) --public --description "SiYuan kernel plugin: document, block and database changes as signed webhooks (n8n)"; }
	@set -e; tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
	gh repo clone $(PLUGIN_REPO) "$$tmp/repo" -- --quiet; \
	git -C "$$tmp/repo" checkout -q -B main; \
	rsync -a --delete $(SYNC_EXCLUDES) ./ "$$tmp/repo/"; \
	printf 'node_modules/\ndist/\npackage.zip\n/index.js\n/index.css\n/kernel.js\n/i18n/\n.eslintcache\n' > "$$tmp/repo/.gitignore"; \
	git -C "$$tmp/repo" add -A; \
	if git -C "$$tmp/repo" diff --cached --quiet; then echo "$(PLUGIN_REPO) is already up to date."; \
	else git -C "$$tmp/repo" commit -q -m "$(MSG)" && git -C "$$tmp/repo" push -q -u origin main && echo "Pushed the sources to $(PLUGIN_REPO)."; fi

## Update the GitHub repository $(PLUGIN_REPO) with the current sources, without a release.
## Works from this folder as is: no git repository is initialized here (temporary clone).
update-repo: publish-repo

## Publish release $(TAG) with package.zip (notes from CHANGELOG.md). Bump the version first.
release: publish-repo
	@! gh release view $(TAG) --repo $(PLUGIN_REPO) >/dev/null 2>&1 || { \
		echo "Release $(TAG) already exists: bump \"version\" in plugin.json and package.json, and add a CHANGELOG section."; exit 1; }
	@set -e; tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
	node scripts/release-notes.mjs $(VERSION) > "$$tmp/notes.md"; \
	gh release create $(TAG) package.zip --repo $(PLUGIN_REPO) --target main --title "$(TAG)" --notes-file "$$tmp/notes.md" --latest
	@echo "Released $(TAG). Bazaar updates of a listed plugin are picked up automatically."

## Propose the plugin to the SiYuan bazaar: PR adding $(PLUGIN_REPO) to plugins.txt (first listing only).
propose: gh-auth
	@test "$(BAZAAR_CONFIRM)" = 1 || { \
		echo "Before proposing, confirm (see scripts/bazaar-pr.md, sent as the PR description):"; \
		echo "  1. no infringing content (fonts, images…);"; \
		echo "  2. you are the author and the license (MIT) permits redistribution of package.zip;"; \
		echo "  3. the complete source code is in $(PLUGIN_REPO)."; \
		echo "Then run: make propose BAZAAR_CONFIRM=1"; exit 1; }
	@gh release view --repo $(PLUGIN_REPO) --json assets -q '.assets[].name' 2>/dev/null | grep -qx package.zip || { \
		echo "$(PLUGIN_REPO) has no latest release with package.zip: run 'make release' first."; exit 1; }
	@set -e; branch=add-$(SIYUAN_PLUGIN_NAME); \
	if gh pr list --repo $(BAZAAR_REPO) --head "$$branch" --state open --json url -q '.[].url' | grep -q .; then \
		echo "A bazaar PR is already open:"; gh pr list --repo $(BAZAAR_REPO) --head "$$branch" --state open; exit 0; fi; \
	gh repo view $(BAZAAR_FORK) >/dev/null 2>&1 || gh repo fork $(BAZAAR_REPO) --clone=false; \
	gh repo sync $(BAZAAR_FORK) --source $(BAZAAR_REPO) --branch main; \
	tmp=$$(mktemp -d); trap 'rm -rf "$$tmp"' EXIT; \
	gh repo clone $(BAZAAR_FORK) "$$tmp/bazaar" -- --quiet --depth 1; \
	cd "$$tmp/bazaar"; \
	if grep -qx "$(PLUGIN_REPO)" plugins.txt; then echo "$(PLUGIN_REPO) is already listed in the bazaar."; exit 0; fi; \
	git checkout -q -b "$$branch"; \
	if [ -n "$$(tail -c1 plugins.txt)" ]; then echo >> plugins.txt; fi; \
	echo "$(PLUGIN_REPO)" >> plugins.txt; \
	git commit -q -am "Add plugin $(PLUGIN_REPO)"; \
	git push -q --force -u origin "$$branch"; \
	cd - >/dev/null; \
	gh pr create --repo $(BAZAAR_REPO) --base main --head "$(GH_OWNER):$$branch" \
		--title "Add plugin $(PLUGIN_REPO)" --body-file scripts/bazaar-pr.md

## Release, then propose to the bazaar.
publish: release propose
