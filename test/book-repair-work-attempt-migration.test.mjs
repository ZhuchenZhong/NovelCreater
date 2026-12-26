import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateBookRepairWorkAttempts } from '../dist/book-closure/repair-work-attempt-migration.js';

const historical = `CREATE TABLE book_repair_work_passes (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL,
 chapter INTEGER NOT NULL CHECK(chapter>=1), revision_pass INTEGER NOT NULL CHECK(revision_pass>=0),
 stage TEXT NOT NULL CHECK(stage IN ('apply','verify')),
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=262144),
 hash TEXT NOT NULL, created_at INTEGER NOT NULL CHECK(created_at>=0),
 UNIQUE(id,project_id), UNIQUE(job_id,chapter,revision_pass,stage),
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
) STRICT;`;
function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE jobs(id TEXT,project_id TEXT,PRIMARY KEY(id,project_id)) STRICT;
    ${historical}
    CREATE INDEX book_repair_work_passes_by_job ON book_repair_work_passes(project_id,job_id,chapter,revision_pass,stage);
    CREATE TABLE proofs(id TEXT PRIMARY KEY,pass_id TEXT,project_id TEXT,raw TEXT,FOREIGN KEY(pass_id,project_id) REFERENCES book_repair_work_passes(id,project_id)) STRICT;
    CREATE TABLE effects(value TEXT) STRICT;
    CREATE VIEW pass_proofs AS SELECT p.id,r.raw FROM book_repair_work_passes p JOIN proofs r ON r.pass_id=p.id;
    CREATE VIEW nested_pass_proofs AS SELECT * FROM pass_proofs;
    CREATE TRIGGER pass_insert AFTER INSERT ON book_repair_work_passes BEGIN INSERT INTO effects VALUES(NEW.id); END;
    CREATE TRIGGER external_job AFTER INSERT ON jobs BEGIN UPDATE book_repair_work_passes SET hash=hash WHERE job_id=NEW.id; END;
    INSERT INTO jobs VALUES('job','project');
    INSERT INTO book_repair_work_passes(rowid,id,project_id,job_id,chapter,revision_pass,stage,payload,hash,created_at)
      VALUES(73,'original','project','job',1,0,'verify','{"version":"book-repair-work-start-v1","marker":"  旧原件\\n𠮷  "}','original-hash',100);
    INSERT INTO proofs VALUES('proof','original','project',' exact retained raw ');
    PRAGMA user_version=32;`);
  return db;
}

test('DB32 repair attempt migration retains exact V1 rows, child proofs, rowids and triggers while widening only verify attempts', t => {
  const db = fixture(t), before = db.prepare('SELECT rowid,* FROM book_repair_work_passes').all(), proofs = db.prepare('SELECT * FROM proofs').all();
  const dependents = db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE type IN ('view','trigger') ORDER BY name").all();
  assert.deepEqual(migrateBookRepairWorkAttempts(db), { migrated: true });
  assert.deepEqual(db.prepare('SELECT rowid,* FROM book_repair_work_passes').all().map(row => ({ ...row })), before.map(row => ({ ...row, attempt: 0 })));
  assert.deepEqual(db.prepare('SELECT * FROM proofs').all(), proofs);
  assert.deepEqual(db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE type IN ('view','trigger') ORDER BY name").all(), dependents);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM effects').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM nested_pass_proofs').get().n, 1);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 32, 'Store advances the database version after all initialization');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const columns = db.prepare('PRAGMA index_info(book_repair_work_passes_by_job)').all().map(row => row.name);
  assert.deepEqual(columns, ['project_id','job_id','chapter','revision_pass','stage','attempt']);
  const insert = db.prepare(`INSERT INTO book_repair_work_passes VALUES(?,'project','job',1,0,?,'{}','hash',101,?)`);
  insert.run('retry-1','verify',1); insert.run('retry-2','verify',2);
  for (const [id,stage,attempt] of [['duplicate','verify',1],['third','verify',3],['negative','verify',-1],['apply','apply',1],['null','verify',null]])
    assert.throws(() => insert.run(id,stage,attempt));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM effects').get().n, 3);
  assert.throws(() => db.exec("DELETE FROM book_repair_work_passes WHERE id='original'"));
  assert.deepEqual(migrateBookRepairWorkAttempts(db), { migrated: false });
});

test('repair attempt migration rolls back invalid foreign keys and restores original schema and FK setting', t => {
  const db = fixture(t); db.exec("PRAGMA foreign_keys=OFF; INSERT INTO proofs VALUES('bad','missing','project','paid bytes'); PRAGMA foreign_keys=ON;");
  const schema = db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY rowid').all(), rows = db.prepare('SELECT rowid,* FROM book_repair_work_passes').all();
  assert.throws(() => migrateBookRepairWorkAttempts(db), { code: 'REPAIR_WORK_ATTEMPT_MIGRATION_FAILED' });
  assert.deepEqual(db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY rowid').all(), schema);
  assert.deepEqual(db.prepare('SELECT rowid,* FROM book_repair_work_passes').all(), rows);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
});

test('repair attempt migration is a no-op for absent table and rejects active transactions or unfamiliar pass constraints', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  assert.deepEqual(migrateBookRepairWorkAttempts(db), { migrated: false });
  db.exec('BEGIN'); assert.throws(() => migrateBookRepairWorkAttempts(db), { code: 'REPAIR_WORK_ATTEMPT_MIGRATION_FAILED' }); db.exec('ROLLBACK');
  db.exec(historical.replace('chapter>=1','chapter>=0'));
  assert.throws(() => migrateBookRepairWorkAttempts(db), { code: 'REPAIR_WORK_ATTEMPT_MIGRATION_FAILED' });
});

test('repair attempt migration rechecks under its write lock after another initializer migrated and recorded a retry', t => {
  const db = fixture(t); let boundary = false;
  const interrupted = new Proxy(db, { get(target, property) {
    if (property === 'exec') return sql => {
      if (sql === 'BEGIN IMMEDIATE' && !boundary) {
        boundary = true; assert.deepEqual(migrateBookRepairWorkAttempts(db), { migrated: true });
        db.exec(`INSERT INTO book_repair_work_passes VALUES('concurrent-retry','project','job',1,0,'verify','{"version":"book-repair-work-start-v2"}','retry-hash',101,1)`);
      }
      return db.exec(sql);
    };
    const value = Reflect.get(target, property, target); return typeof value === 'function' ? value.bind(target) : value;
  } });
  assert.deepEqual(migrateBookRepairWorkAttempts(interrupted), { migrated: false });
  assert.equal(boundary, true);
  assert.deepEqual(db.prepare('SELECT id,attempt FROM book_repair_work_passes ORDER BY rowid').all().map(row => ({ ...row })),
    [{ id: 'original', attempt: 0 }, { id: 'concurrent-retry', attempt: 1 }]);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(db.isTransaction, false);
});
