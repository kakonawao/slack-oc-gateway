import { access, constants, realpath, stat } from "node:fs/promises";
import path from "node:path";

export interface Config {
  slackBotToken: string;
  slackAppToken: string;
  allowedUsers: Set<string>;
  baseDirectory: string;
  opencodeBin: string;
  opencodeHost: string;
  opencodePort: number;
  databasePath: string;
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export async function loadConfig(): Promise<Config> {
  const configuredBase = required("OPENCODE_BASE_DIR");
  if (!path.isAbsolute(configuredBase)) throw new Error("OPENCODE_BASE_DIR must be an absolute path.");
  const baseDirectory = await realpath(configuredBase);
  const baseInfo = await stat(baseDirectory);
  if (!baseInfo.isDirectory()) throw new Error("OPENCODE_BASE_DIR must point to a directory.");
  await access(baseDirectory, constants.R_OK | constants.W_OK);

  const allowedUsers = new Set(required("SLACK_ALLOWED_USER_IDS").split(",").map((id) => id.trim()).filter(Boolean));
  if (!allowedUsers.size) throw new Error("SLACK_ALLOWED_USER_IDS must contain at least one Slack user ID.");

  const port = Number(process.env.OPENCODE_PORT ?? "43921");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("OPENCODE_PORT must be a valid TCP port.");
  const host = process.env.OPENCODE_HOST?.trim() || "127.0.0.1";
  if (host !== "127.0.0.1") throw new Error("OPENCODE_HOST must remain 127.0.0.1 so the OpenCode API is not exposed on the network.");

  return {
    slackBotToken: required("SLACK_BOT_TOKEN"),
    slackAppToken: required("SLACK_APP_TOKEN"),
    allowedUsers,
    baseDirectory,
    opencodeBin: process.env.OPENCODE_BIN?.trim() || "opencode",
    opencodeHost: host,
    opencodePort: port,
    databasePath: path.resolve(process.env.GATEWAY_DB_PATH?.trim() || "./data/gateway.sqlite"),
  };
}
