// Sessão do WhatsApp guardada no Postgres (no lugar de arquivos em disco).
// Mesmo formato do useMultiFileAuthState do Baileys: uma linha por chave.
import { BufferJSON, initAuthCreds, proto } from 'baileys';
import { pool } from './db.js';

const ler = async (id) => {
  const r = await pool.query('select value from zap.auth where id = $1', [id]);
  return r.rows[0] ? JSON.parse(r.rows[0].value, BufferJSON.reviver) : null;
};

export async function usePgAuthState() {
  const creds = (await ler('creds')) || initAuthCreds();

  const keys = {
    async get(type, ids) {
      if (!ids.length) return {};
      const r = await pool.query('select id, value from zap.auth where id = any($1)', [ids.map((id) => `${type}-${id}`)]);
      const porId = new Map(r.rows.map((x) => [x.id, x.value]));
      const out = {};
      for (const id of ids) {
        const bruto = porId.get(`${type}-${id}`);
        if (!bruto) continue;
        let v = JSON.parse(bruto, BufferJSON.reviver);
        if (type === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
        out[id] = v;
      }
      return out;
    },
    async set(data) {
      const upserts = [], deletes = [];
      for (const type in data) {
        for (const id in data[type]) {
          const v = data[type][id];
          if (v) upserts.push([`${type}-${id}`, JSON.stringify(v, BufferJSON.replacer)]);
          else deletes.push(`${type}-${id}`);
        }
      }
      for (let i = 0; i < upserts.length; i += 300) {
        const bloco = upserts.slice(i, i + 300);
        const params = bloco.flat();
        const values = bloco.map((_, j) => `($${j * 2 + 1}, $${j * 2 + 2})`).join(',');
        await pool.query(`insert into zap.auth (id, value) values ${values} on conflict (id) do update set value = excluded.value`, params);
      }
      if (deletes.length) await pool.query('delete from zap.auth where id = any($1)', [deletes]);
    },
  };

  return {
    state: { creds, keys },
    saveCreds: () => pool.query(
      'insert into zap.auth (id, value) values ($1, $2) on conflict (id) do update set value = excluded.value',
      ['creds', JSON.stringify(creds, BufferJSON.replacer)],
    ),
  };
}

// Apaga a sessão (quando você desconecta o aparelho no celular)
export const limparSessao = () => pool.query('delete from zap.auth');
