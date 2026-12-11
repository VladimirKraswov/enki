import type { ScheduleDTO } from '../protocol.ts';
import { text, type Database, type Row } from '../store/db.ts';
import type { EventJournal } from '../store/events.ts';
import { validSchedule } from './validation.ts';

function decode(row: Row | undefined): ScheduleDTO | undefined {
  if (!row) return;
  try {
    const value: unknown = JSON.parse(text(row, 'body'));
    return validSchedule(value) && value.id === row.id ? value : undefined;
  } catch { return undefined; }
}

export class ScheduleStore {
  constructor(private readonly db: Database, private readonly journal: EventJournal) {}

  get(id: string) { return decode(this.db.get('SELECT id,body FROM schedules WHERE id=?', id)); }

  list(filter: { directory?: string; sessionID?: string } = {}) {
    const tasks: ScheduleDTO[] = [];
    let skipped = 0;
    for (const row of this.db.all('SELECT id,body FROM schedules')) {
      const task = decode(row);
      if (!task) skipped++;
      else if ((!filter.directory || filter.directory === task.directory) && (!filter.sessionID || filter.sessionID === task.sessionID)) tasks.push(task);
    }
    return { tasks, skipped };
  }

  save(task: ScheduleDTO): void {
    this.db.run("INSERT INTO schedules(id,session_id,directory,body) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
      task.id, task.sessionID, task.directory, JSON.stringify(task));
    this.journal.append(task.directory, task.sessionID, { type: "schedule.updated", properties: { sessionID: task.sessionID, task } });
  }

  remove(task: ScheduleDTO) {
    this.db.run('DELETE FROM schedules WHERE id=?', task.id);
    this.journal.append(task.directory, task.sessionID, { type: 'schedule.removed', properties: { sessionID: task.sessionID, id: task.id } });
  }
}
