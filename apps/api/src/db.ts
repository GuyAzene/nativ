import { SQL } from 'bun';

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

export const sql = new SQL({
  hostname: process.env.PGHOST ?? 'localhost',
  port: Number(process.env.PGPORT ?? 5432),
  database: required('PGDATABASE'),
  username: required('PGUSER'),
  password: required('PGPASSWORD'),
});
