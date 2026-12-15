import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface ThreadSession {
  channelId: string;
  threadTs: string;
  projectName: string;
  projectPath: string;
  sessionId: string | null;
  createdAt: string;
}

export interface Project {
  name: string;
  relativePath: string;
  createdBy: string;
  createdAt: string;
}

export class SessionStore {
  private readonly db: DatabaseSync;

  constructor(databasePath: string) {
    this.db = new DatabaseSync(databasePath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS thread_sessions (
        channel_id TEXT NOT NULL,
        thread_ts TEXT NOT NULL,
        project_name TEXT NOT NULL,
        project_path TEXT NOT NULL,
        session_id TEXT UNIQUE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (channel_id, thread_ts)
      );
      CREATE TABLE IF NOT EXISTS projects (
        name TEXT PRIMARY KEY COLLATE NOCASE,
        relative_path TEXT NOT NULL UNIQUE,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `);
  }

  static async open(databasePath: string): Promise<SessionStore> {
    await mkdir(path.dirname(databasePath), { recursive: true });
    return new SessionStore(databasePath);
  }

  get(channelId: string, threadTs: string): ThreadSession | undefined {
    return this.db.prepare(`
      SELECT channel_id AS channelId, thread_ts AS threadTs, project_name AS projectName,
        project_path AS projectPath, session_id AS sessionId, created_at AS createdAt
      FROM thread_sessions WHERE channel_id = ? AND thread_ts = ?
    `).get(channelId, threadTs) as ThreadSession | undefined;
  }

  listProjects(): Project[] {
    return this.db.prepare(`
      SELECT name, relative_path AS relativePath, created_by AS createdBy, created_at AS createdAt
      FROM projects ORDER BY name COLLATE NOCASE
    `).all() as Project[];
  }

  getProject(name: string): Project | undefined {
    return this.db.prepare(`
      SELECT name, relative_path AS relativePath, created_by AS createdBy, created_at AS createdAt
      FROM projects WHERE name = ?
    `).get(name) as Project | undefined;
  }

  addProject(name: string, relativePath: string, createdBy: string): boolean {
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO projects (name, relative_path, created_by) VALUES (?, ?, ?)
    `).run(name, relativePath, createdBy);
    return result.changes === 1;
  }

  removeProject(name: string): boolean {
    const result = this.db.prepare("DELETE FROM projects WHERE name = ?").run(name);
    return result.changes === 1;
  }

  reserve(channelId: string, threadTs: string, projectName: string, projectPath: string): boolean {
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO thread_sessions (channel_id, thread_ts, project_name, project_path)
      VALUES (?, ?, ?, ?)
    `).run(channelId, threadTs, projectName, projectPath);
    return result.changes === 1;
  }

  attachSession(channelId: string, threadTs: string, sessionId: string): void {
    const result = this.db.prepare(`
      UPDATE thread_sessions SET session_id = ? WHERE channel_id = ? AND thread_ts = ? AND session_id IS NULL
    `).run(sessionId, channelId, threadTs);
    if (result.changes !== 1) throw new Error("Could not save the OpenCode session mapping.");
  }

  close(): void {
    this.db.close();
  }
}
