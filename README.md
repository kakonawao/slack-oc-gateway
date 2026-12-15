# Slack ↔ OpenCode Gateway

A small Linux gateway that creates one persistent OpenCode session for each Slack thread.

## Requirements

- Node.js 24 or newer
- OpenCode CLI v2.5.1 (or a compatible V2 release) on `PATH`
- A Slack app configured for Socket Mode
- Slack CLI for linked app development

The gateway uses OpenCode's supported V2 HTTP client and event stream. It starts `opencode serve` bound to `127.0.0.1`; it does not expose an API listener to the network. The local CLI was verified as `opencode v2.5.1` during implementation.

## Slack app setup

Enable Socket Mode and create an app-level token with `connections:write`. Add bot token scopes `app_mentions:read`, `chat:write`, `channels:history`, and `commands` (also add `groups:history` if the app will be invited to private channels). Subscribe the bot to `app_mention` and `message.channels` (and `message.groups` for private channels). Install the app and copy the bot and app tokens into the local environment.

Set `SLACK_ALLOWED_USER_IDS` to the Slack member IDs allowed to create and continue OpenCode sessions. The allowlist is required; an empty allowlist prevents startup.

### Syncing the manifest

The repository `manifest.json` is the source of truth for the app's slash commands, OAuth scopes, and event subscriptions. Whenever you add or change a Slack command (for example, a new slash command or `/oc` usage hint), update `manifest.json` and sync it to the linked app:

```sh
make manifest-diff
make sync-manifest
```

Restart the app with `make run` so it picks up the new command. If the manifest changes OAuth scopes, reinstall the app to grant the new permissions:

```sh
slack-cli app install --manifest-source=local
```

Use `slack-cli manifest sync --manifest-source=remote` instead if you edited the manifest in the Slack app settings UI and want to pull it back into the project.

## Configure and run

```sh
cp .env.example .env
# Edit .env and set the Slack credentials, allowed user IDs, and Dev directory.
make run
```

`make run` installs dependencies when needed, validates the Node.js version, `.env` settings, and OpenCode CLI, and starts the gateway. For a direct local run, use `npm start`; the package script loads `.env` and starts the same TypeScript entry point. Use `make dev` for watch mode, `make setup` to prepare dependencies and `.env` without starting, and `make check` to run lint and typecheck.

Set `OPENCODE_BASE_DIR` to the absolute path of the directory containing your development projects. Projects are not available to the bot until an authorized user opts them in through Slack. Use these commands:

```text
/oc project add
/oc project list
/oc project remove <name>
```

The add form accepts a project name and a path relative to `OPENCODE_BASE_DIR`. The gateway checks that it resolves to a readable and writable directory within the configured base, then stores the enrollment in SQLite. Members listed in `SLACK_ALLOWED_USER_IDS` can manage and use enrolled projects.

Project enrollment selects a working directory; it is not a sandbox. OpenCode tools run as the gateway's OS user and retain that user's filesystem and network permissions. Treat every ID in `SLACK_ALLOWED_USER_IDS` as trusted with that level of access. Removing a project prevents new sessions from using it but does not stop existing sessions.

The gateway starts OpenCode with a limited environment and a random, per-run password for its loopback API. This password does not sandbox OpenCode tools, which run as the gateway's OS user. Provider credentials from environment variables are not passed through; configure providers in OpenCode's credential store with `opencode auth login`.

Use the bot in Slack with a top-level mention:

```text
@opencode-gw project api-service investigate the failing tests
```

Continue by replying in that message's thread. The initial project is fixed for the lifetime of that thread. The SQLite database stores project enrollments and thread mappings; it defaults to `./data/gateway.sqlite`. Set `GATEWAY_DB_PATH` to move it. Keep `.env` and the database on a private, backed-up filesystem.

## Behavior and limits

- Every accepted top-level mention creates a new OpenCode session and stores its ID against the Slack channel and thread timestamp.
- Subsequent replies in that thread are sent to the same session, in order. Separate threads can run concurrently.
- OpenCode events provide completion and failure signals. The gateway reconnects its event stream after disconnects.
- OpenCode permissions are left at the user's configured defaults. The gateway does not enable automatic approval.
- At most four requests run at once, with up to eight queued tasks per thread; longer assistant responses are capped at 20,000 characters before they are sent to Slack.
- The gateway does not currently support stopping sessions, Slack-based permission approval, or attaching to pre-existing sessions.
- If gateway startup finds a reserved thread with no session ID, it reports a pending setup instead of creating another session. Remove that incomplete row from SQLite only after checking that no corresponding OpenCode session was created.

## OpenCode data location

The gateway inherits the environment of the process that starts it, including `XDG_DATA_HOME`. Ensure OpenCode can write its normal configuration and log directories. On this restricted development host, the CLI needed `XDG_DATA_HOME=/tmp/oc-gw-data` to run its help command; a normal Linux service should use a writable, persistent location owned by its service account.
