import { App, LogLevel } from "@slack/bolt";
import { loadConfig } from "./config.js";
import { OpenCodeGateway } from "./opencode.js";
import { isValidProjectName, resolveProjectDirectory } from "./projects.js";
import { SessionStore } from "./store.js";

const config = await loadConfig();
const store = await SessionStore.open(config.databasePath);
const opencode = new OpenCodeGateway(config.opencodeBin, config.opencodeHost, config.opencodePort);
await opencode.start();

const app = new App({
  token: config.slackBotToken,
  appToken: config.slackAppToken,
  socketMode: true,
  logLevel: LogLevel.INFO,
});

const queues = new Map<string, { promise: Promise<void>; pending: number }>();
const recentEventIds = new Map<string, number>();
const MAX_ACTIVE_PROMPTS = 4;
const MAX_QUEUED_TASKS_PER_THREAD = 8;
const MAX_STREAMED_OUTPUT_CHARS = 20_000;
const RECENT_EVENT_TTL_MS = 10 * 60 * 1000;
const MAX_RECENT_EVENTS = 2_000;
let activePrompts = 0;
let botUserId: string | undefined;

function escapeSlackMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function isDuplicateEvent(eventId: unknown): boolean {
  if (typeof eventId !== "string" || !eventId) return false;
  const now = Date.now();
  for (const [id, seenAt] of recentEventIds) {
    if (now - seenAt <= RECENT_EVENT_TTL_MS) break;
    recentEventIds.delete(id);
  }
  if (recentEventIds.has(eventId)) return true;
  recentEventIds.set(eventId, now);
  while (recentEventIds.size > MAX_RECENT_EVENTS) {
    const oldest = recentEventIds.keys().next().value as string | undefined;
    if (!oldest) break;
    recentEventIds.delete(oldest);
  }
  return false;
}

const projectAddView = (channelId: string) => ({
  type: "modal" as const,
  callback_id: "project_add_submit",
  private_metadata: JSON.stringify({ channelId }),
  title: { type: "plain_text" as const, text: "Add project" },
  submit: { type: "plain_text" as const, text: "Add project" },
  close: { type: "plain_text" as const, text: "Cancel" },
  blocks: [
    {
      type: "input" as const,
      block_id: "project_name",
      label: { type: "plain_text" as const, text: "Project name" },
      element: {
        type: "plain_text_input" as const,
        action_id: "value",
        placeholder: { type: "plain_text" as const, text: "my-project" },
      },
    },
    {
      type: "input" as const,
      block_id: "project_path",
      label: { type: "plain_text" as const, text: "Folder under your Dev directory" },
      element: {
        type: "plain_text_input" as const,
        action_id: "value",
        placeholder: { type: "plain_text" as const, text: "packages/my-project" },
      },
      hint: { type: "plain_text" as const, text: "Enter a relative path under OPENCODE_BASE_DIR. The path must be a readable and writable directory." },
    },
  ],
});

function projectAddField(view: { state: { values: object } }, blockId: string): string {
  const values = view.state.values as Record<string, Record<string, { value?: unknown }> | undefined>;
  const value = values[blockId]?.value?.value;
  return typeof value === "string" ? value.trim() : "";
}

function queue(key: string, task: () => Promise<void>): Promise<void> | undefined {
  const state = queues.get(key) ?? { promise: Promise.resolve(), pending: 0 };
  if (state.pending >= MAX_QUEUED_TASKS_PER_THREAD) return undefined;
  state.pending += 1;
  const current = state.promise.catch(() => undefined).then(task);
  state.promise = current;
  queues.set(key, state);
  const cleanup = (): void => {
    state.pending -= 1;
    if (state.pending === 0 && queues.get(key) === state) queues.delete(key);
  };
  void current.then(cleanup, cleanup);
  return current;
}

function plainText(text: string): string {
  return text.replace(/<@[^>]+>/g, " ").trim();
}

function parseInitialPrompt(text: string): { projectName: string; prompt: string } | undefined {
  const match = /^project\s+([a-zA-Z0-9][a-zA-Z0-9._-]*)\s+([\s\S]+)$/i.exec(plainText(text));
  if (!match?.[1] || !match[2]?.trim()) return undefined;
  return { projectName: match[1], prompt: match[2].trim() };
}

async function promptAndReply(channel: string, threadTs: string, sessionId: string, prompt: string, hasReservedSlot = false): Promise<void> {
  if (!hasReservedSlot && activePrompts >= MAX_ACTIVE_PROMPTS) {
    await app.client.chat.postMessage({
      channel,
      thread_ts: threadTs,
      text: `The gateway is already handling ${MAX_ACTIVE_PROMPTS} requests. Try again when one finishes.`,
    });
    return;
  }
  if (!hasReservedSlot) activePrompts += 1;

  let streamed = "";
  let streamedTruncated = false;
  let timer: NodeJS.Timeout | undefined;
  let lastUpdated = Date.now();
  try {
    const progress = await app.client.chat.postMessage({ channel, thread_ts: threadTs, text: "OpenCode is working…" });
    const flushProgress = async (): Promise<void> => {
      if (!progress.ts) return;
      lastUpdated = Date.now();
      const text = streamed.slice(0, 3500) || "OpenCode is working…";
      await app.client.chat.update({ channel, ts: progress.ts, text: escapeSlackMrkdwn(text), mrkdwn: true });
    };

    try {
      await opencode.prompt(sessionId, prompt, (delta) => {
        const remaining = MAX_STREAMED_OUTPUT_CHARS - streamed.length;
        if (delta.length > remaining) streamedTruncated = true;
        if (remaining > 0) streamed += delta.slice(0, remaining);
        if (Date.now() - lastUpdated >= 800) {
          void flushProgress().catch((error) => console.error("Could not update Slack progress:", error));
        } else if (!timer) {
          timer = setTimeout(() => {
            timer = undefined;
            void flushProgress().catch((error) => console.error("Could not update Slack progress:", error));
          }, Math.max(100, 800 - (Date.now() - lastUpdated)));
        }
      });
      if (timer) clearTimeout(timer);
      let extracted = { text: "", truncated: false };
      try {
        extracted = extractAssistantText(await opencode.messages(sessionId));
      } catch (error) {
        console.error("Could not retrieve OpenCode session context:", error);
      }
      let reply = extracted.text || streamed.trim() || "OpenCode finished without a text response.";
      if (extracted.truncated || (!extracted.text && streamedTruncated)) reply += "\n\n[Response truncated by the gateway.]";
      const chunks = reply.match(/[\s\S]{1,3500}/g) ?? [reply];
      if (progress.ts) await app.client.chat.update({ channel, ts: progress.ts, text: escapeSlackMrkdwn(chunks[0]!), mrkdwn: true });
      for (const chunk of chunks.slice(1)) {
        await app.client.chat.postMessage({ channel, thread_ts: threadTs, text: escapeSlackMrkdwn(chunk), mrkdwn: true });
      }
    } catch (error) {
      if (timer) clearTimeout(timer);
      const message = `OpenCode could not complete the request: ${error instanceof Error ? error.message : "unknown error"}`;
      if (progress.ts) await app.client.chat.update({ channel, ts: progress.ts, text: escapeSlackMrkdwn(message) });
      else await app.client.chat.postMessage({ channel, thread_ts: threadTs, text: escapeSlackMrkdwn(message) });
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (!hasReservedSlot) activePrompts -= 1;
  }
}

function extractAssistantText(raw: unknown): { text: string; truncated: boolean } {
  let entries: unknown[] = [];
  let hasOlderPage = false;
  let newestFirst = false;
  if (Array.isArray(raw)) {
    entries = raw;
  } else if (raw && typeof raw === "object" && "data" in raw && Array.isArray(raw.data)) {
    entries = raw.data;
    hasOlderPage = Boolean((raw as { cursor?: { previous?: unknown } }).cursor?.previous);
    newestFirst = true;
  }
  entries = newestFirst ? [...entries].reverse() : [...entries];
  const isUserMessage = (entry: unknown): boolean => {
    if (!entry || typeof entry !== "object") return false;
    const record = entry as { info?: { role?: string }; type?: string };
    return record.info?.role === "user" || record.type === "user";
  };
  let lastUserIndex = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (isUserMessage(entries[index])) {
      lastUserIndex = index;
      break;
    }
  }
  if (lastUserIndex < 0 && hasOlderPage) return { text: "", truncated: true };

  let text = "";
  let truncated = false;
  for (const entry of entries.slice(lastUserIndex + 1)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as {
      info?: { role?: string };
      type?: string;
      parts?: Array<{ type?: string; text?: string }>;
      content?: Array<{ type?: string; text?: string }>;
    };
    if (record.info?.role !== "assistant" && record.type !== "assistant") continue;
    for (const part of record.parts ?? record.content ?? []) {
      if (part.type !== "text" || !part.text) continue;
      const separator = text ? "\n" : "";
      const remaining = MAX_STREAMED_OUTPUT_CHARS - text.length - separator.length;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      text += separator + part.text.slice(0, remaining);
      if (part.text.length > remaining) truncated = true;
    }
    if (truncated) break;
  }
  return { text: text.trim(), truncated };
}

app.command("/oc", async ({ ack, body, client, command, respond }) => {
  if (!config.allowedUsers.has(body.user_id)) {
    await ack({ response_type: "ephemeral", text: "You are not authorized to manage OpenCode projects." });
    return;
  }

  const [resource, action, projectName] = command.text.trim().split(/\s+/);
  if (resource !== "project" || !action) {
    await ack({
      response_type: "ephemeral",
      text: "Project commands: `/oc project add`, `/oc project list`, `/oc project remove <name>`.",
    });
    return;
  }

  if (action === "add") {
    await ack();
    try {
      await client.views.open({ trigger_id: body.trigger_id, view: projectAddView(command.channel_id) });
    } catch (error) {
      console.error("Could not open project enrollment modal:", error);
      await respond({ response_type: "ephemeral", text: "Could not open the project form. Try the command again." });
    }
    return;
  }

  if (action === "list") {
    const projects = store.listProjects();
    const text = projects.length
      ? `Enrolled projects:\n${projects.map((project) => `• \`${escapeSlackMrkdwn(project.name)}\` — \`${escapeSlackMrkdwn(project.relativePath)}\``).join("\n")}`
      : "No projects are enrolled. Use `/oc project add` to opt one in.";
    await ack({ response_type: "ephemeral", text });
    return;
  }

  if (action === "remove" && projectName && isValidProjectName(projectName)) {
    const removed = store.removeProject(projectName);
    await ack({
      response_type: "ephemeral",
      text: removed
        ? `Removed \`${projectName}\` from the project registry. Existing Slack threads keep their OpenCode sessions.`
        : `No enrolled project named \`${projectName}\` was found.`,
    });
    return;
  }

  await ack({
    response_type: "ephemeral",
    text: "Use `/oc project add`, `/oc project list`, or `/oc project remove <name>`.",
  });
});

app.view("project_add_submit", async ({ ack, body, client, view }) => {
  if (!config.allowedUsers.has(body.user.id)) {
    await ack({ response_action: "errors", errors: { project_name: "You are not authorized to manage projects." } });
    return;
  }

  const name = projectAddField(view, "project_name");
  const relativePath = projectAddField(view, "project_path");
  const errors: Record<string, string> = {};
  if (!isValidProjectName(name)) errors.project_name = "Use letters, numbers, '.', '_' or '-' and start with a letter or number.";
  if (!relativePath) errors.project_path = "Enter a path relative to OPENCODE_BASE_DIR.";

  let project: { absolutePath: string; relativePath: string } | undefined;
  if (!errors.project_path) {
    try {
      project = await resolveProjectDirectory(config.baseDirectory, relativePath);
    } catch (error) {
      errors.project_path = error instanceof Error ? error.message : "Could not use that project directory.";
    }
  }

  if (project && !errors.project_name) {
    if (store.getProject(name)) errors.project_name = `A project named "${name}" is already enrolled.`;
    else if (store.listProjects().some((entry) => entry.relativePath === project?.relativePath)) {
      errors.project_path = "That directory is already enrolled under another name.";
    }
  }

  if (Object.keys(errors).length || !project) {
    await ack({ response_action: "errors", errors });
    return;
  }

  if (!store.addProject(name, project.relativePath, body.user.id)) {
    await ack({ response_action: "errors", errors: { project_name: "That project name or directory is already enrolled." } });
    return;
  }

  await ack();
  try {
    const metadata = JSON.parse(view.private_metadata ?? "{}") as { channelId?: unknown };
    if (typeof metadata.channelId === "string") {
      await client.chat.postEphemeral({
        channel: metadata.channelId,
        user: body.user.id,
        text: `Enrolled \`${escapeSlackMrkdwn(name)}\` at \`${escapeSlackMrkdwn(project.relativePath)}\`. Start a session with: @opencode-gw project ${escapeSlackMrkdwn(name)} <prompt>`,
      });
    }
  } catch (error) {
    console.error("Project was enrolled, but Slack could not display the confirmation:", error);
  }
});

async function startThread(args: { channel: string; ts: string; user: string; text: string }): Promise<void> {
  if (!config.allowedUsers.has(args.user)) {
    await app.client.chat.postMessage({ channel: args.channel, thread_ts: args.ts, text: "You are not authorized to use this bot." });
    return;
  }
  const parsed = parseInitialPrompt(args.text);
  if (!parsed) {
    const names = store.listProjects().map((project) => project.name).join(", ") || "none yet; use `/oc project add`";
    await app.client.chat.postMessage({
      channel: args.channel,
      thread_ts: args.ts,
      text: `Start a session with: @${botUserId ? `<@${botUserId}>` : "opencode-gw"} project <name> <prompt>\nEnrolled projects: ${escapeSlackMrkdwn(names)}`,
    });
    return;
  }
  const project = store.getProject(parsed.projectName);
  if (!project) {
    const names = store.listProjects().map((entry) => entry.name).join(", ") || "none yet; use `/oc project add`";
    await app.client.chat.postMessage({ channel: args.channel, thread_ts: args.ts, text: `Unknown project ${escapeSlackMrkdwn(parsed.projectName)}. Enrolled projects: ${escapeSlackMrkdwn(names)}` });
    return;
  }
  let projectPath: string;
  try {
    projectPath = (await resolveProjectDirectory(config.baseDirectory, project.relativePath)).absolutePath;
  } catch (error) {
    await app.client.chat.postMessage({
      channel: args.channel,
      thread_ts: args.ts,
      text: `Project ${escapeSlackMrkdwn(parsed.projectName)} is unavailable under the configured Dev directory. Remove and enroll it again if the folder moved.`,
    });
    console.error(`Enrolled project ${parsed.projectName} could not be resolved:`, error);
    return;
  }
  const projectName = project.name;

  const key = `${args.channel}:${args.ts}`;
  const queued = queue(key, async () => {
    const existing = store.get(args.channel, args.ts);
    if (existing?.sessionId) {
      await app.client.chat.postMessage({ channel: args.channel, thread_ts: args.ts, text: "This thread already has an OpenCode session. Reply in this thread to continue." });
      return;
    }
    if (activePrompts >= MAX_ACTIVE_PROMPTS) {
      await app.client.chat.postMessage({ channel: args.channel, thread_ts: args.ts, text: `The gateway is already handling ${MAX_ACTIVE_PROMPTS} requests. Try again when one finishes.` });
      return;
    }
    activePrompts += 1;
    try {
      if (!existing && !store.reserve(args.channel, args.ts, projectName, projectPath)) {
        await app.client.chat.postMessage({ channel: args.channel, thread_ts: args.ts, text: "This thread is already being set up. Try again in a moment." });
        return;
      }
      const reservation = store.get(args.channel, args.ts);
      if (!reservation || reservation.projectPath !== projectPath) {
        await app.client.chat.postMessage({ channel: args.channel, thread_ts: args.ts, text: "This thread has a pending session setup. Contact the gateway administrator if it remains stuck." });
        return;
      }

      try {
        await app.client.chat.postMessage({ channel: args.channel, thread_ts: args.ts, text: `Starting an OpenCode session in ${escapeSlackMrkdwn(projectName)}…` });
        const session = await opencode.createSession(projectPath);
        store.attachSession(args.channel, args.ts, session.id);
        await promptAndReply(args.channel, args.ts, session.id, parsed.prompt, true);
      } catch (error) {
        console.error("Failed to start OpenCode thread:", error);
        const message = `OpenCode could not start the session: ${error instanceof Error ? error.message : "unknown error"}`;
        await app.client.chat.postMessage({ channel: args.channel, thread_ts: args.ts, text: escapeSlackMrkdwn(message) });
      }
    } finally {
      activePrompts -= 1;
    }
  });
  if (!queued) {
    await app.client.chat.postMessage({ channel: args.channel, thread_ts: args.ts, text: "This thread has too many queued requests. Wait for one to finish before adding another." });
    return;
  }
  await queued;
}

async function continueThread(args: { channel: string; threadTs: string; user: string; text: string }): Promise<void> {
  if (!config.allowedUsers.has(args.user) || !args.text.trim()) return;
  const key = `${args.channel}:${args.threadTs}`;
  const queued = queue(key, async () => {
    const mapping = store.get(args.channel, args.threadTs);
    if (!mapping?.sessionId) return;
    await promptAndReply(args.channel, args.threadTs, mapping.sessionId, plainText(args.text));
  });
  if (!queued) {
    await app.client.chat.postMessage({ channel: args.channel, thread_ts: args.threadTs, text: "This thread has too many queued requests. Wait for one to finish before adding another." });
    return;
  }
  await queued;
}

app.event("app_mention", async ({ body, event }) => {
  if (isDuplicateEvent(body.event_id)) return;
  if ("user" in event && "channel" in event && "ts" in event && !event.thread_ts) {
    void startThread({ channel: event.channel, ts: event.ts, user: event.user, text: event.text }).catch((error) => console.error(error));
  }
});

app.event("message", async ({ body, event }) => {
  if (isDuplicateEvent(body.event_id)) return;
  if (!("user" in event) || !("channel" in event) || !("text" in event) || !("thread_ts" in event)) return;
  if (event.subtype || !event.thread_ts || event.user === botUserId) return;
  void continueThread({ channel: event.channel, threadTs: event.thread_ts, user: event.user, text: event.text }).catch((error) => console.error(error));
});

const auth = await app.client.auth.test();
botUserId = auth.user_id;
await app.start();
console.log(`Slack ↔ OpenCode gateway connected as ${auth.user}.`);

async function shutdown(signal: string): Promise<void> {
  console.log(`Received ${signal}; shutting down.`);
  await app.stop();
  await opencode.stop();
  store.close();
  process.exit(0);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
