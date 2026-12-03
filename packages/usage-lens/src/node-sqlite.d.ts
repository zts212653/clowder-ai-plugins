// Minimal local declaration for the Node built-in used by this package.
// The workspace pins `@types/node` 20, which predates `node:sqlite` types.
declare module 'node:sqlite' {
  export interface StatementChanges {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  }
  export class StatementSync {
    run(...params: unknown[]): StatementChanges;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    setReadBigInts(enabled: boolean): void;
  }
  export class DatabaseSync {
    constructor(path: string, options?: { open?: boolean; readOnly?: boolean });
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}
