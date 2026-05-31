import { SQL } from 'bun';

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

// Prefer POSTGRES_PASSWORD (the Infisical secret name, the source of
// truth) and fall back to PGPASSWORD for compatibility. The API
// container is launched via `infisical run`, which injects
// POSTGRES_PASSWORD; the value no longer lives in any .env file.
const requiredAny = (...names: string[]) => {
  for (const name of names) {
    const value = process.env[name];
    if (value) return value;
  }
  throw new Error(`none of ${names.join(', ')} is set`);
};

export const sql = new SQL({
  hostname: process.env.PGHOST ?? 'localhost',
  port: Number(process.env.PGPORT ?? 5432),
  database: required('PGDATABASE'),
  username: required('PGUSER'),
  password: requiredAny('POSTGRES_PASSWORD', 'PGPASSWORD'),
});
