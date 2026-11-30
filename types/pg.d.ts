/**
 * types/pg.d.ts — минимальная декларация `pg` (8.x).
 * @types/pg отсутствует в локальном npm-кэше (офлайн), поэтому декларация
 * ведётся в репозитории. Поверхность — ровно то, что использует проект:
 * Pool/PoolClient/QueryResult/DatabaseError. При появлении @types/pg
 * файл удаляется.
 */
declare module "pg" {
  export interface QueryConfig {
    text: string;
    values?: unknown[];
    name?: string;
  }

  export interface QueryResultRow {
    [column: string]: unknown;
  }

  export interface QueryResult<T extends object = QueryResultRow> {
    rows: T[];
    rowCount: number | null;
    command: string;
    oid: number | null;
    fields: Array<{ name: string; dataTypeID: number }>;
  }

  export class PoolClient {
    query<R extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
    query<R extends object = Record<string, unknown>>(config: QueryConfig): Promise<QueryResult<R>>;
    release(afterReleaseError?: Error | boolean): void;
    connect(): Promise<void>;
    end(): Promise<void>;
  }

  export interface PoolConfig {
    connectionString?: string;
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
    max?: number;
    idleTimeoutMillis?: number;
  }

  export class Pool {
    constructor(config?: PoolConfig);
    connect(): Promise<PoolClient>;
    query<R extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
    query<R extends object = Record<string, unknown>>(config: QueryConfig): Promise<QueryResult<R>>;
    end(): Promise<void>;
  }

  export class Client {
    constructor(config?: PoolConfig);
    connect(): Promise<void>;
    query<R extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
    query<R extends object = Record<string, unknown>>(config: QueryConfig): Promise<QueryResult<R>>;
    end(): Promise<void>;
  }

  export class DatabaseError extends Error {
    code: string;
    severity: string;
    position?: string;
  }

  export const types: {
    setTypeParser(oid: number, transform: (value: string) => unknown): void;
  };

  const pg: {
    Pool: typeof Pool;
    PoolClient: typeof PoolClient;
    Client: typeof Client;
    DatabaseError: typeof DatabaseError;
  };
  export default pg;
}
