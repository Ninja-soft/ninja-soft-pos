// Aplica migraciones del repo a prod vía Management API, una por transacción,
// registrando la fila en supabase_migrations.schema_migrations con la versión del archivo.
// Uso: node scripts/db/apply-migrations-api.mjs supabase/migrations <archivo1.sql> [archivo2.sql ...]
// Proyecto: SUPABASE_PROJECT_REF (default: prod). Método usado en los deploys de tanda desde v0.2.12
// (no hace falta `supabase link` ni la contraseña de la base). Ver docs/13-deployment.md §4.2.
// Requiere SUPABASE_ACCESS_TOKEN (no se imprime). Se detiene en el primer error.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REF = process.env.SUPABASE_PROJECT_REF || "hrkditzrsavehnhngakb";
if (!/^[a-z]{20}$/.test(REF)) { console.error("SUPABASE_PROJECT_REF inválido"); process.exit(2); }
const token = process.env.SUPABASE_ACCESS_TOKEN;
if (!token) { console.error("falta SUPABASE_ACCESS_TOKEN"); process.exit(2); }
const [dir, ...files] = process.argv.slice(2);

async function q(query) {
  const r = await fetch(`https://api.supabase.com/v1/projects/${REF}/database/query`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 2000)}`);
  return JSON.parse(text);
}

for (const f of files) {
  const m = f.match(/^(\d{14})_(.+)\.sql$/);
  if (!m) throw new Error(`nombre inválido: ${f}`);
  const [, version, name] = m;
  const done = await q(`select 1 from supabase_migrations.schema_migrations where version='${version}' or name='${name}'`);
  if (done.length) { console.log(`SKIP ${f} (ya registrada)`); continue; }
  const sql = readFileSync(join(dir, f), "utf8");
  const tag = "$mig_" + version + "$";
  if (sql.includes(tag)) throw new Error("tag en el archivo");
  const wrapped = `begin;\n${sql}\n;\ninsert into supabase_migrations.schema_migrations (version, name, statements) values ('${version}', '${name}', array[${tag}${sql}${tag}]);\ncommit;`;
  const t0 = Date.now();
  try {
    await q(wrapped);
  } catch (e) {
    console.error(`FAIL ${f}: ${e.message}`);
    process.exit(1);
  }
  console.log(`OK ${f} (${Date.now() - t0} ms)`);
}
