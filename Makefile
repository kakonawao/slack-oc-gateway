SHELL := /bin/bash
.DEFAULT_GOAL := help

ENV_FILE := .env
NODE_MIN_MAJOR := 24
STAMP := node_modules/.install-stamp

.PHONY: help setup env deps check-node check-env run dev sync-manifest manifest-diff lint typecheck check

help:
	@printf '%s\n' \
		'Targets:' \
		'  make run             Install dependencies, validate setup, and start the gateway' \
		'  make dev             Start the gateway with file watching' \
		'  make setup           Create .env (if missing) and install dependencies' \
		'  make sync-manifest   Push manifest.json changes to the linked Slack app' \
		'  make manifest-diff   Show differences between manifest.json and the Slack app' \
		'  make lint            Run Biome checks' \
		'  make typecheck       Run TypeScript checks' \
		'  make check           Run lint and typecheck'

setup: env deps

env:
	@if [ ! -f $(ENV_FILE) ]; then \
		cp .env.example $(ENV_FILE); \
		echo "Created $(ENV_FILE) from .env.example."; \
		echo "Edit $(ENV_FILE) with your Slack credentials and OPENCODE_BASE_DIR, then re-run make run."; \
		exit 1; \
	fi

deps: $(STAMP)

$(STAMP): package.json package-lock.json
	npm ci
	@touch $@

check-node:
	@command -v node >/dev/null 2>&1 || { echo "Node.js $(NODE_MIN_MAJOR)+ is required but 'node' was not found."; exit 1; }
	@node -e 'const major = Number(process.versions.node.split(".")[0]); if (major < $(NODE_MIN_MAJOR)) { console.error("Node.js $(NODE_MIN_MAJOR)+ is required; found v" + process.versions.node + "."); process.exit(1); }'

check-env: env
	@node --env-file=$(ENV_FILE) -e 'const fs = require("node:fs"); const path = require("node:path"); const required = ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "SLACK_ALLOWED_USER_IDS", "OPENCODE_BASE_DIR"]; const missing = required.filter((name) => { const value = (process.env[name] || "").trim(); return !value || value.includes("replace-me"); }); if (missing.length) { console.error("Set these values in $(ENV_FILE): " + missing.join(", ")); process.exit(1); } const base = process.env.OPENCODE_BASE_DIR.trim(); if (!path.isAbsolute(base) || !fs.existsSync(base) || !fs.statSync(base).isDirectory()) { console.error("OPENCODE_BASE_DIR must be an absolute path to an existing directory."); process.exit(1); } const bin = (process.env.OPENCODE_BIN || "opencode").trim() || "opencode"; const executable = (name) => { const { accessSync, constants } = fs; if (name.includes("/")) { try { accessSync(name, constants.X_OK); return true; } catch { return false; } } return (process.env.PATH || "").split(path.delimiter).some((dir) => { try { accessSync(path.join(dir, name), constants.X_OK); return true; } catch { return false; } }); }; if (!executable(bin)) { console.error("OpenCode CLI not found: " + bin + ". Install it or set OPENCODE_BIN in $(ENV_FILE)."); process.exit(1); }'

check-slack-cli:
	@command -v slack-cli >/dev/null 2>&1 || { echo "Slack CLI not found on PATH."; exit 1; }

run: env deps check-node check-env
	npm start

dev: env deps check-node check-env
	npm run dev

sync-manifest: check-slack-cli
	slack-cli manifest sync --manifest-source=local

manifest-diff: check-slack-cli
	slack-cli manifest diff

lint: deps
	npm run lint

typecheck: deps
	npm run typecheck

check: lint typecheck
