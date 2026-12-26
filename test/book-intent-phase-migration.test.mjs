import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateBookIntentPhases } from '../dist/book-closure/intent-phase-migration.js';

function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE jobs(id TEXT PRIMARY KEY,phase TEXT CHECK(phase IN ('draft','check','revise','commit','done')),candidate TEXT REFERENCES candidates(id),lease_token TEXT,fence INTEGER) STRICT;
    CREATE TABLE candidates(id TEXT PRIMARY KEY,job_id TEXT REFERENCES jobs(id)) STRICT;
    CREATE TABLE model_requests(id TEXT PRIMARY KEY,job_id TEXT REFERENCES jobs(id),phase TEXT CHECK(phase IN ('draft','check','revise')),outcome TEXT) STRICT;
    CREATE TABLE received(id TEXT PRIMARY KEY,request_id TEXT REFERENCES model_requests(id)) STRICT;
    CREATE TABLE effects(id INTEGER PRIMARY KEY,value TEXT) STRICT;
    CREATE INDEX requests_job ON model_requests(job_id);
    CREATE VIEW request_jobs AS SELECT r.id,j.phase FROM model_requests r JOIN jobs j ON j.id=r.job_id;
    CREATE VIEW nested_view AS SELECT * FROM request_jobs;
    CREATE TRIGGER request_insert AFTER INSERT ON model_requests BEGIN INSERT INTO effects(value) VALUES(NEW.id); END;
    CREATE TRIGGER external_trigger AFTER INSERT ON candidates BEGIN UPDATE jobs SET candidate=NEW.id WHERE id=NEW.job_id; END;
    INSERT INTO jobs(rowid,id,phase,lease_token,fence) VALUES(20,'job','check','live-owner',7);
    INSERT INTO candidates VALUES('candidate','job');
    INSERT INTO model_requests(rowid,id,job_id,phase,outcome) VALUES(30,'request','job','check',NULL);
    INSERT INTO received VALUES('received','request');
    PRAGMA user_version=30;`);
  return db;
}

test('DB30 phase migration preserves cyclic FKs, rowids, live requests, exact indexes/views/triggers, and emits no copy side effects', t => {
  const db = fixture(t), before = db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE type IN ('index','view','trigger') AND sql IS NOT NULL ORDER BY name").all();
  const jobs = db.prepare('SELECT rowid,* FROM jobs').all(), requests = db.prepare('SELECT rowid,* FROM model_requests').all();
  assert.deepEqual(migrateBookIntentPhases(db), { migrated: true, tables: ['jobs','model_requests'] });
  assert.deepEqual(db.prepare('SELECT rowid,* FROM jobs').all(), jobs);
  assert.deepEqual(db.prepare('SELECT rowid,* FROM model_requests').all(), requests);
  assert.deepEqual(db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE type IN ('index','view','trigger') AND sql IS NOT NULL ORDER BY name").all(), before);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM effects').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM nested_view').get().n, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 30);
  db.exec("UPDATE jobs SET phase='intent'; UPDATE model_requests SET phase='intent';");
  assert.throws(() => db.exec("UPDATE jobs SET phase='unknown'"));
  assert.deepEqual(migrateBookIntentPhases(db), { migrated: false, tables: [] });
  db.exec("INSERT INTO model_requests VALUES('next','job','intent',NULL)");
  assert.equal(db.prepare('SELECT COUNT(*) n FROM effects').get().n, 2);
  assert.throws(() => db.exec("DELETE FROM jobs WHERE id='job'"));
});

test('migration rolls back every schema/data change on FK validation failure and restores foreign_keys', t => {
  const db = fixture(t); db.exec("PRAGMA foreign_keys=OFF; INSERT INTO received VALUES('bad','missing'); PRAGMA foreign_keys=ON;");
  const before = db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY rowid').all();
  assert.throws(() => migrateBookIntentPhases(db), { code: 'INTENT_PHASE_MIGRATION_FAILED' });
  assert.deepEqual(db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY rowid').all(), before);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.throws(() => db.exec("UPDATE jobs SET phase='intent'"));
});

test('empty/new schema is a no-op; an active transaction or unfamiliar CHECK is rejected', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const foreignKeys = db.prepare('PRAGMA foreign_keys').get().foreign_keys;
  assert.deepEqual(migrateBookIntentPhases(db), { migrated: false, tables: [] });
  db.exec('BEGIN'); assert.throws(() => migrateBookIntentPhases(db), { code: 'INTENT_PHASE_MIGRATION_FAILED' }); db.exec('ROLLBACK');
  db.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,phase TEXT CHECK(phase IN ('draft','other'))) STRICT");
  assert.throws(() => migrateBookIntentPhases(db), { code: 'INTENT_PHASE_MIGRATION_FAILED' });
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, foreignKeys);
});
