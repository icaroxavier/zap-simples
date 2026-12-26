// Sessão do WhatsApp guardada no Postgres (no lugar de arquivos em disco).
// Mesmo formato do useMultiFileAuthState do Baileys: uma linha por chave.
// `q` é a função de consulta da conta (já aponta para o schema dela).
import { BufferJSON, initAuthCreds, proto } from 'baileys';

export async function usePgAuthState(q) {
  const ler = async (id) => {
    const r = await q('select value from zap.auth where id = $1', [id]);
    return r.rows[0] ? JSON.parse(r.rows[0].value, BufferJSON.reviver) : null;
  };
  const creds = (await ler('creds')) || initAuthCreds();

  const keys = {
    async get(type, ids) {
      if (!ids.length) return {};
      const r = await q('select id, value from zap.auth where id = any($1)', [ids.map((id) => `${type}-${id}`)]);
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
        if (type === 'message-secret') continue; // uma linha por mensagem recebida: não cabe no banco. Sem ela, o Baileys usa o getMessage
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
        await q(`insert into zap.auth (id, value) values ${values} on conflict (id) do update set value = excluded.value`, params);
      }
      if (deletes.length) await q('delete from zap.auth where id = any($1)', [deletes]);
    },
  };

  return {
    state: { creds, keys },
    saveCreds: () => q(
      'insert into zap.auth (id, value) values ($1, $2) on conflict (id) do update set value = excluded.value',
      ['creds', JSON.stringify(creds, BufferJSON.replacer)],
    ),
  };
}

// Apaga a sessão (quando o aparelho é desconectado no celular)
export const limparSessao = (q) => q("delete from zap.auth where id not like 'inicio:%'");

// A conta já foi vinculada a um celular alguma vez? (tem sessão salva)
export async function temSessao(q) {
  const r = await q("select value from zap.auth where id = 'creds'"); // banco fora do ar não é "sem sessão": quem chama tenta de novo
  try { return !!(r.rows[0] && JSON.parse(r.rows[0].value).me); } catch { return false; }
}
