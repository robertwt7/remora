import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { KDF, keyFromPassphrase, newToken, open, seal, sha256, type KdfParams } from './crypto.ts';
import { DEFAULT_SETTINGS, RemoraError } from './types.ts';
import type { Agent, LogEvent, Service, Settings } from './types.ts';

const SCHEMA = 1;
const KEEP_EVENTS_MS = 90 * 24 * 3600_000;

/**
 * One SQLite file. Whatever matters is in `sealed`, encrypted: a connection's address and rules sit
 * in the same record as its credential, so nobody can point a saved key at another server.
 */
export class Vault {
  readonly #db: DatabaseSync;
  readonly #keyFile: string;
  #key: Buffer | undefined;

  constructor(path: string, keyFile: string) {
    this.#keyFile = keyFile;
    this.#db = new DatabaseSync(path);
    // Waiting comes first: a daemon that is just ending has the file for a moment.
    this.#db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value BLOB NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS sealed (
        name TEXT PRIMARY KEY, nonce BLOB NOT NULL, data BLOB NOT NULL, changed_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, agent TEXT NOT NULL, service TEXT NOT NULL,
        action TEXT NOT NULL, result TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_at ON events (at);
    `);
    const version = this.#meta('schema');
    if (version && Number(version.toString()) > SCHEMA) {
      this.#db.close();
      throw new RemoraError('ERROR', 'This vault was made by a newer Remora. Update Remora first.');
    }
  }

  #meta(name: string): Buffer | undefined {
    const row = this.#db.prepare('SELECT value FROM meta WHERE name = ?').get(name);
    return row ? Buffer.from(row.value as Uint8Array) : undefined;
  }

  #setMeta(name: string, value: string | Uint8Array): void {
    this.#db
      .prepare(
        'INSERT INTO meta VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value',
      )
      .run(name, typeof value === 'string' ? Buffer.from(value) : value);
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  get exists(): boolean {
    return this.#meta('wrapped') !== undefined;
  }

  get hasPassphrase(): boolean {
    return this.#meta('mode')?.toString() === 'passphrase';
  }

  get unlocked(): boolean {
    return this.#key !== undefined;
  }

  async create(passphrase: string | undefined): Promise<void> {
    if (this.exists) throw new RemoraError('ERROR', 'There is a vault already.');
    const key = randomBytes(32);
    await this.#wrap(key, passphrase, () => this.#setMeta('schema', String(SCHEMA)));
    this.#key = key;
  }

  /** Locks the data key inside another key: one made from the passphrase, or one kept in a file. */
  async #wrap(key: Buffer, passphrase: string | undefined, also?: () => void): Promise<void> {
    const salt = randomBytes(16);
    let outer: Buffer;
    if (passphrase === undefined) {
      outer = randomBytes(32);
      rmSync(this.#keyFile, { force: true });
      writeFileSync(this.#keyFile, outer, { mode: 0o600, flag: 'wx' });
    } else {
      outer = await keyFromPassphrase(passphrase, salt);
    }
    const wrapped = seal(outer, 'data-key', key);
    this.#transaction(() => {
      this.#setMeta('mode', passphrase === undefined ? 'file' : 'passphrase');
      this.#setMeta('salt', salt);
      this.#setMeta('kdf', JSON.stringify(KDF));
      this.#setMeta('wrapped', Buffer.concat([wrapped.nonce, wrapped.data]));
      also?.();
    });
    if (passphrase !== undefined) rmSync(this.#keyFile, { force: true });
  }

  async #unwrap(passphrase: string | undefined): Promise<Buffer | undefined> {
    const wrapped = this.#meta('wrapped');
    if (!wrapped) throw new RemoraError('LOCKED', 'There is no vault yet. Run: remora setup');
    let outer: Buffer;
    if (this.hasPassphrase) {
      if (passphrase === undefined) return undefined;
      const params = JSON.parse(this.#meta('kdf')!.toString()) as KdfParams;
      if (params.n > 2 ** 20 || params.r > 32 || params.p > 8) return undefined;
      outer = await keyFromPassphrase(passphrase, this.#meta('salt')!, params);
    } else {
      if (!existsSync(this.#keyFile)) {
        throw new RemoraError('ERROR', `The vault's key file is missing: ${this.#keyFile}`);
      }
      outer = readFileSync(this.#keyFile);
    }
    try {
      return open(outer, 'data-key', {
        nonce: wrapped.subarray(0, 12),
        data: wrapped.subarray(12),
      });
    } catch {
      return undefined;
    }
  }

  async unlock(passphrase?: string): Promise<boolean> {
    const key = await this.#unwrap(passphrase);
    if (!key) return false;
    this.#key = key;
    return true;
  }

  /** Whether someone knows the passphrase, without changing anything. */
  async knows(passphrase: string | undefined): Promise<boolean> {
    const key = await this.#unwrap(passphrase);
    key?.fill(0);
    return key !== undefined;
  }

  async changePassphrase(next: string | undefined): Promise<void> {
    await this.#wrap(this.#needKey(), next);
  }

  lock(): void {
    this.#key?.fill(0);
    this.#key = undefined;
  }

  close(): void {
    this.lock();
    this.#db.close();
  }

  #needKey(): Buffer {
    if (!this.exists) throw new RemoraError('LOCKED', 'There is no vault yet. Run: remora setup');
    if (!this.#key) throw new RemoraError('LOCKED', 'The vault is locked. Run: remora unlock');
    return this.#key;
  }

  #read<T>(name: string): T | undefined {
    const key = this.#needKey();
    const row = this.#db.prepare('SELECT nonce, data FROM sealed WHERE name = ?').get(name);
    if (!row) return undefined;
    try {
      const sealed = { nonce: row.nonce as Uint8Array, data: row.data as Uint8Array };
      return JSON.parse(open(key, name, sealed).toString()) as T;
    } catch {
      throw new RemoraError(
        'ERROR',
        `The record "${name}" was changed or damaged, so it isn't used.`,
      );
    }
  }

  #write(name: string, value: unknown): void {
    const { nonce, data } = seal(this.#needKey(), name, Buffer.from(JSON.stringify(value)));
    this.#db
      .prepare(
        `INSERT INTO sealed VALUES (?, ?, ?, ?) ON CONFLICT (name) DO UPDATE
         SET nonce = excluded.nonce, data = excluded.data, changed_at = excluded.changed_at`,
      )
      .run(name, nonce, data, Date.now());
  }

  #names(prefix: string): string[] {
    return this.#db
      .prepare('SELECT name FROM sealed WHERE substr(name, 1, ?) = ? ORDER BY name')
      .all(prefix.length, prefix)
      .map((row) => (row.name as string).slice(prefix.length));
  }

  #remove(name: string): boolean {
    const gone = this.#db.prepare('DELETE FROM sealed WHERE name = ?').run(name).changes > 0;
    if (gone) this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return gone;
  }

  /** Names are readable while the vault is locked. Nothing else about a connection is. */
  serviceIds(): string[] {
    return this.#names('service/');
  }

  service(id: string): Service | undefined {
    return this.#read<Service>(`service/${id}`);
  }

  services(): Service[] {
    return this.serviceIds().map((id) => this.service(id)!);
  }

  saveService(service: Service): void {
    this.#write(`service/${service.id}`, service);
  }

  removeService(id: string): boolean {
    this.#needKey();
    return this.#remove(`service/${id}`);
  }

  settings(): Settings {
    return { ...DEFAULT_SETTINGS, ...this.#read<Partial<Settings>>('settings') };
  }

  saveSettings(settings: Settings): void {
    this.#write('settings', settings);
  }

  agents(): Agent[] {
    return this.#names('agent/').map((id) => this.#read<Agent>(`agent/${id}`)!);
  }

  /** Returns the token. It's shown once: only its hash is kept. */
  addAgent(id: string, only: string[] | undefined, expiresAt: number | undefined): string {
    if (this.#names('agent/').includes(id)) {
      throw new RemoraError('ERROR', `There is an agent called ${id} already.`);
    }
    const token = newToken('rma');
    const agent: Agent = { id, tokenHash: sha256(token), createdAt: Date.now() };
    if (only) agent.only = only;
    if (expiresAt) agent.expiresAt = expiresAt;
    this.#write(`agent/${id}`, agent);
    return token;
  }

  removeAgent(id: string): boolean {
    this.#needKey();
    return this.#remove(`agent/${id}`);
  }

  findAgent(token: string): Agent | undefined {
    const hash = sha256(token);
    return this.agents().find((agent) => agent.tokenHash === hash);
  }

  record(event: Omit<LogEvent, 'at'>): void {
    this.#db
      .prepare('INSERT INTO events (at, agent, service, action, result) VALUES (?, ?, ?, ?, ?)')
      .run(Date.now(), event.agent, event.service, event.action.slice(0, 300), event.result);
  }

  events(limit: number, service?: string): LogEvent[] {
    this.#db.prepare('DELETE FROM events WHERE at < ?').run(Date.now() - KEEP_EVENTS_MS);
    const rows = this.#db
      .prepare(
        `SELECT at, agent, service, action, result FROM events
         WHERE ? IS NULL OR service = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(service ?? null, service ?? null, limit);
    return rows.reverse() as unknown as LogEvent[];
  }
}
