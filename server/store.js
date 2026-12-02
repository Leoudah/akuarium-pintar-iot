import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import mysql from 'mysql2/promise';

const telemetrySchema = "(id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp BIGINT NOT NULL, payload TEXT NOT NULL)";
const cycleSchema = "(id INTEGER PRIMARY KEY AUTOINCREMENT, started BIGINT NOT NULL, ended BIGINT NULL, state VARCHAR(10) NOT NULL, trigger_value INT NOT NULL, ph DOUBLE NOT NULL, turbidity DOUBLE NOT NULL)";
const readHistory = 'SELECT payload FROM readings ORDER BY id DESC LIMIT ?';
const recentCycles = 'SELECT id, started, ended, state, trigger_value AS triggerValue, ph, turbidity FROM cycles ORDER BY id DESC LIMIT 20';
const selectOpen = 'SELECT id FROM cycles WHERE ended IS NULL ORDER BY id DESC LIMIT 1';
const createCycle = 'INSERT INTO cycles(started, state, trigger_value, ph, turbidity) VALUES (?, ?, ?, ?, ?)';
const updateCycle = 'UPDATE cycles SET state = ?, ended = ? WHERE id = ?';
const insertReading = 'INSERT INTO readings(timestamp, payload) VALUES (?, ?)';
const asCycles = (rows) => rows.map(({ triggerValue, ...record }) => ({ ...record, trigger: triggerValue }));

export async function createStore({ mysqlUrl, file }) {
  if (mysqlUrl) {
    const db = mysql.createPool(mysqlUrl);
    try {
      const toMySQL = (schema) => schema.replace('INTEGER PRIMARY KEY AUTOINCREMENT', 'BIGINT UNSIGNED PRIMARY KEY AUTO_INCREMENT');
      await db.query('CREATE TABLE IF NOT EXISTS readings ' + toMySQL(telemetrySchema));
      await db.query('CREATE TABLE IF NOT EXISTS cycles ' + toMySQL(cycleSchema));
    } catch (error) {
      await db.end();
      throw error;
    }
    return {
      name: 'MySQL',
      async save(reading) {
        const session = await db.getConnection();
        try {
          await session.beginTransaction();
          await session.execute(insertReading, [reading.timestamp, JSON.stringify(reading)]);
          const [[open]] = await session.query(selectOpen);
          if (open) await session.execute(updateCycle, [reading.state, isComplete(reading), open.id]);
          else if (reading.state === 'DRAIN') {
            await session.execute(createCycle, [reading.timestamp, reading.state, reading.kga, reading.ph, reading.turbidity]);
          }
          await session.commit();
        } catch (error) {
          await session.rollback();
          throw error;
        } finally {
          session.release();
        }
      },
      async history(limit) {
        const [rows] = await db.query(readHistory, [limit]);
        return rows.reverse().map((row) => JSON.parse(row.payload));
      },
      async cycles() {
        const [rows] = await db.query(recentCycles);
        return asCycles(rows);
      },
      close: () => db.end()
    };
  }

  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE IF NOT EXISTS readings ' + telemetrySchema);
  db.exec('CREATE TABLE IF NOT EXISTS cycles ' + cycleSchema);
  const commands = [insertReading, selectOpen, createCycle, updateCycle, readHistory, recentCycles].map((query) => db.prepare(query));
  return {
    name: 'SQLite',
    async save(reading) {
      db.exec('BEGIN IMMEDIATE');
      try {
        commands[0].run(reading.timestamp, JSON.stringify(reading));
        const open = commands[1].get();
        if (open) commands[3].run(reading.state, isComplete(reading), open.id);
        else if (reading.state === 'DRAIN') commands[2].run(reading.timestamp, reading.state, reading.kga, reading.ph, reading.turbidity);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    async history(limit) { return commands[4].all(limit).reverse().map((row) => JSON.parse(row.payload)); },
    async cycles() { return asCycles(commands[5].all()); },
    close: () => db.close()
  };
}
function isComplete(reading) {
  return reading.state === 'IDLE' || reading.state === 'ALARM' ? reading.timestamp : null;
}
