import type { DatabaseKind } from "@/lib/ipc";

/** The new-connection picker's tile order and badges (TablePlus's list). */
export const TABLEPLUS_PICKER_ORDER: readonly DatabaseKind[] = [
  "mysql",
  "mariadb",
  "sqlite",
  "duckdb",
  "cassandra",
  "cockroachdb",
  "snowflake",
  "postgres",
  "greenplum",
  "redshift",
  "sqlserver",
  "redis",
  "mongodb",
  "dynamodb",
  "elasticsearch",
  "vertica",
  "clickhouse",
  "bigquery",
  "libsql",
  "d1",
];

export const PICKER_BADGE: Readonly<
  Record<DatabaseKind, { text: string; color: string; label: string }>
> = {
  postgres: { text: "Pg", color: "#1599d4", label: "PostgreSQL" },
  cockroachdb: { text: "Cr", color: "#55b800", label: "Cockroach" },
  greenplum: { text: "Gp", color: "#87c700", label: "Greenplum" },
  redshift: { text: "Rs", color: "#2169a6", label: "Amazon Redshift" },
  mysql: { text: "Ms", color: "#f7941d", label: "MySQL" },
  mariadb: { text: "Ma", color: "#2b9ea8", label: "MariaDB" },
  sqlite: { text: "Sl", color: "#9700f8", label: "SQLite" },
  libsql: { text: "Ls", color: "#2ab195", label: "LibSQL" },
  d1: { text: "D1", color: "#f3942b", label: "Cloudflare D1" },
  duckdb: { text: "Du", color: "#050505", label: "DuckDB" },
  sqlserver: { text: "Ss", color: "#8e9eb2", label: "Microsoft SQL Server" },
  clickhouse: { text: "Ch", color: "#e2c900", label: "ClickHouse" },
  snowflake: { text: "Nf", color: "#20afd3", label: "Snowflake" },
  bigquery: { text: "Bq", color: "#4177d4", label: "BigQuery" },
  vertica: { text: "Ve", color: "#00274a", label: "Vertica" },
  cassandra: { text: "Cs", color: "#333333", label: "Cassandra" },
  redis: { text: "Re", color: "#bd210b", label: "Redis (Beta)" },
  mongodb: { text: "Mg", color: "#08794b", label: "MongoDB" },
  elasticsearch: { text: "Es", color: "#08aaa8", label: "Elasticsearch" },
  dynamodb: { text: "Dn", color: "#1764a5", label: "DynamoDB" },
};
