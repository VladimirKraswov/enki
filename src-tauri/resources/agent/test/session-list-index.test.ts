import { expect, it } from "vitest";
import path from "node:path";
import { Database } from "../src/store/db.ts";
import { SessionCatalog } from "../src/sessions/catalog.ts";
import { EventJournal } from "../src/store/events.ts";
import { tempDir } from "./temp-files.ts";

it("indexes recent active roots on reopening an existing database without changing its rows", () => {
  const file = path.join(tempDir("recent-index"), "runtime.sqlite");
  const before = new Database(file);
  before.db.exec("DROP INDEX IF EXISTS sessions_recent_active");
  before.db.exec(`INSERT INTO sessions(id,directory,title,created,updated,origin,parent_id,deleted,archived) VALUES
    ('old','/p','Old',1,5,'{"kind":"pi"}',NULL,NULL,NULL),
    ('new','/p','New',1,10,'{"kind":"pi"}',NULL,NULL,NULL),
    ('child','/p','Child',1,20,'{"kind":"pi"}','new',NULL,NULL),
    ('deleted','/p','Deleted',1,21,'{"kind":"pi"}',NULL,1,NULL),
    ('archived','/p','Archived',1,22,'{"kind":"pi"}',NULL,NULL,1)`);
  before.close();
  const after = new Database(file);
  try {
    const catalog = new SessionCatalog(after, new EventJournal(after));
    const first = catalog.recent({archived:false, limit:1});
    expect(first.records.map(row => row.id)).toEqual(["new"]);
    expect(catalog.recent({archived:false, limit:1, cursor:first.cursor!}).records.map(row => row.id)).toEqual(["old"]);
    expect(catalog.recent({archived:true}).records.map(row => row.id)).toEqual(["archived"]);
    const plan = after.all(`EXPLAIN QUERY PLAN SELECT * FROM sessions WHERE deleted IS NULL AND parent_id IS NULL AND archived IS NULL
      AND (updated, id) < (?, ?) ORDER BY updated DESC, id DESC LIMIT 21`, 10, "new");
    expect(plan.map(row => row.detail).join(" ")).toContain("sessions_recent_active");
    expect(plan.map(row => row.detail).join(" ")).not.toContain("TEMP B-TREE");
    expect(after.get("SELECT count(*) AS n FROM sessions")?.n).toBe(5);
  } finally { after.close(); }
});
