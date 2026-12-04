// Conexão com o Postgres (Supabase) e helpers de escrita em lote
import pg from 'pg';

if (!process.env.DATABASE_URL) {
  console.error('Defina DATABASE_URL no .env');
  process.exit(1);
}

export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 4,
  idleTimeoutMillis: 30_000,
});
pool.on('error', (e) => console.error('erro no pool do Postgres:', e.message));

export const q = (sql, params) => pool.query(sql, params);

// Consulta de uma conta: o SQL é escrito com "zap." e vira o schema da conta (ex.: zap_u2).
// Cada conta tem seu próprio schema, então os dados de uma pessoa nunca se misturam com os de outra.
export function consultaDaConta(schema) {
  if (!/^zap(_u\d+)?$/.test(schema)) throw new Error('schema inválido: ' + schema);
  return schema === 'zap' ? q : (sql, params) => pool.query(sql.replace(/\bzap\./g, schema + '.'), params);
}

// INSERT ... VALUES (...), (...) ON CONFLICT ... em blocos de 300 linhas
// Junta linhas repetidas (mesma chave) num lote só: o Postgres não aceita a mesma chave 2x no ON CONFLICT.
// Campos não nulos das linhas mais novas sobrescrevem os anteriores.
export function dedupe(rows, keyCols) {
  const mapa = new Map();
  for (const r of rows) {
    const k = keyCols.map((c) => r[c]).join('\u0000');
    const atual = mapa.get(k);
    if (!atual) { mapa.set(k, { ...r }); continue; }
    for (const [c, v] of Object.entries(r)) if (v != null) atual[c] = v;
  }
  return [...mapa.values()];
}

export async function upsertMany(table, cols, rows, conflict, updateCols, consulta = q) {
  rows = dedupe(rows, conflict.split(',').map((s) => s.trim()));
  if (!rows.length) return;
  for (let i = 0; i < rows.length; i += 300) {
    const bloco = rows.slice(i, i + 300);
    const params = [];
    const values = bloco.map((r) => '(' + cols.map((c) => { params.push(r[c] ?? null); return '$' + params.length; }).join(',') + ')');
    const set = updateCols.length
      ? 'do update set ' + updateCols.map((c) => (c.includes('=') ? c : `${c} = excluded.${c}`)).join(', ')
      : 'do nothing';
    await consulta(`insert into zap.${table} (${cols.join(',')}) values ${values.join(',')} on conflict (${conflict}) ${set}`, params);
  }
}
