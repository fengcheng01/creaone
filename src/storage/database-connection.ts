import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';

// 预览与后台索引仅需要 SQLite，完整工作台的数据模型由 Store 按需加载。
export class DatabaseConnection {
  readonly db: DatabaseSync;
  readonly incrementalReader: boolean;

  constructor(home: string, migrate?: (db: DatabaseSync) => void) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.incrementalReader = !migrate && (process.platform === 'darwin' || process.platform === 'win32') && import.meta.url.endsWith('.js');
    this.db = new DatabaseSync(join(home, 'creaone.sqlite'), { allowExtension: this.incrementalReader });
    try {
      if (this.incrementalReader) {
        // 只在工作线程启动时加载随应用打包的只读函数，执行其他 SQL 之前立即禁用扩展加载。
        const extension = process.platform === 'win32' ? 'dll' : 'dylib';
        const reader = new URL('./artifact-reader.' + extension, import.meta.url);
        reader.pathname = reader.pathname.replace('/app.asar/', '/app.asar.unpacked/');
        this.db.loadExtension(fileURLToPath(reader));
        this.db.enableLoadExtension(false);
      }
      if (!migrate) this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA journal_size_limit=8388608');
      else migrate(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  all<T>(sql: string, ...values: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...values) as T[];
  }

  get<T>(sql: string, ...values: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...values) as T | undefined;
  }

  run(sql: string, ...values: SQLInputValue[]) {
    return this.db.prepare(sql).run(...values);
  }

  transaction<T>(work: () => T): T {
    if (this.db.isTransaction) {
      const point = 'nested_' + randomUUID().replaceAll('-', '');
      this.db.exec('SAVEPOINT ' + point);
      try {
        const value = work();
        this.db.exec('RELEASE ' + point);
        return value;
      } catch (error) {
        this.db.exec('ROLLBACK TO ' + point);
        this.db.exec('RELEASE ' + point);
        throw error;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
