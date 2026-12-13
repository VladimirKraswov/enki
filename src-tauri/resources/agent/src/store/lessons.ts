// Self-improvement without rewriting production prompts: the agent records a
// short lesson after a corrected mistake, and later turns of the same directory
// see a few of them. Bounded, durable, advisory text — never new authority.
import { randomUUID } from "node:crypto";
import { integer, text, type Database } from "./db.ts";

export interface Lesson { id: string; directory: string; text: string; created: number; origin?:'recorded'|'outcome' }

export const LESSON_LIMIT = 500;
export const LESSONS_PER_DIRECTORY = 50;
export const LESSONS_IN_PROMPT = 5;

export { lessonFromOutcome } from "../skills/standard-lessons.ts";

export class LessonStore {
  constructor(private readonly db: Database) {
    this.db.run("CREATE TABLE IF NOT EXISTS lessons(id TEXT PRIMARY KEY, directory TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL)");
    this.db.run("CREATE INDEX IF NOT EXISTS lessons_dir ON lessons(directory, created)");
    this.db.run('CREATE TABLE IF NOT EXISTS lesson_origins(id TEXT PRIMARY KEY REFERENCES lessons(id) ON DELETE CASCADE, origin TEXT NOT NULL)');
  }

  add(directory: string, value: string,origin:'outcome'|'recorded'='recorded'): Lesson {
    const clean = value.trim().replace(/\s+/g, " ").slice(0, LESSON_LIMIT);
    if (!clean) throw new Error("Пустой урок не сохраняется.");
    const existing = this.db.get("SELECT id,created FROM lessons WHERE directory=? AND text=? ORDER BY created DESC,rowid DESC LIMIT 1", directory, clean);
    if (existing) return { id: text(existing, 'id'), directory, text: clean, created: integer(existing, 'created') };
    const lesson: Lesson = { id: randomUUID(), directory, text: clean, created: Date.now() };
    this.db.run("INSERT INTO lessons(id,directory,text,created) VALUES(?,?,?,?)", lesson.id, directory, lesson.text, lesson.created);
    this.db.run('INSERT INTO lesson_origins(id,origin) VALUES(?,?)',lesson.id,origin);
    // Bounded per directory: the oldest drop out.
    this.db.run("DELETE FROM lessons WHERE directory=? AND id NOT IN (SELECT id FROM lessons WHERE directory=? ORDER BY created DESC,rowid DESC LIMIT ?)",
      directory, directory, LESSONS_PER_DIRECTORY);
    return lesson;
  }

  /** Idempotent capture used by automatic lessons: an exact duplicate is a no-op. */
  addIfNew(directory: string, value: string): Lesson | null {
    const clean = value.trim().replace(/\s+/g, " ").slice(0, LESSON_LIMIT);
    if (!clean) return null;
    const existing = this.db.get("SELECT id FROM lessons WHERE directory=? AND text=?", directory, clean);
    if (existing) return null;
    return this.add(directory, clean,'outcome');
  }

  list(directory: string, limit = LESSONS_IN_PROMPT): Lesson[] {
    return this.db.all("SELECT id,directory,text,created,(SELECT origin FROM lesson_origins WHERE id=ranked.id) AS origin FROM (SELECT *,rowid AS seq,row_number() OVER(PARTITION BY text ORDER BY created DESC,rowid DESC) AS pos FROM lessons WHERE directory=?) AS ranked WHERE pos=1 ORDER BY created DESC,seq DESC LIMIT ?", directory, limit)
      .map(row => ({ id: text(row, "id"), directory, text: text(row, "text"), created: integer(row, "created"),
        ...(row.origin==='recorded'||row.origin==='outcome'?{origin:row.origin as 'recorded'|'outcome'}:{}) }));
  }
}
