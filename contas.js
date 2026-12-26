// Contas de usuário: cada pessoa tem login, senha, chave de API e o próprio WhatsApp.
// Os dados de cada conta ficam num schema separado do Postgres (zap_u<id>); a primeira conta,
// criada a partir de APP_USER/APP_PASS/API_KEY, usa o schema `zap` que já existia.
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pool, q } from './db.js';

const scryptAsync = (senha, sal) => new Promise((ok, erro) =>
  crypto.scrypt(senha, sal, 64, (e, k) => (e ? erro(e) : ok(k))));

export async function hashSenha(senha) {
  const sal = crypto.randomBytes(16);
  return `scrypt:${sal.toString('hex')}:${(await scryptAsync(senha, sal)).toString('hex')}`;
}
export async function conferirSenha(senha, guardado) {
  const [, salHex, hashHex] = String(guardado).split(':');
  if (!salHex || !hashHex) return false;
  const calc = await scryptAsync(String(senha ?? ''), Buffer.from(salHex, 'hex'));
  const esperado = Buffer.from(hashHex, 'hex');
  return calc.length === esperado.length && crypto.timingSafeEqual(calc, esperado);
}
// Chave de API: só o hash fica no banco; a chave aparece uma vez, ao ser criada
const hashChave = (k) => crypto.createHash('sha256').update(String(k)).digest('hex');
const novaChave = () => 'zs_' + crypto.randomBytes(24).toString('base64url');

// Estrutura das contas. Em produção ela já foi criada por migração (ver docs/schema.sql);
// aqui só cria se estiver faltando (ex.: banco novo em que o app é dono de tudo).
export async function prepararBanco() {
  const existe = await q("select to_regclass('contas.usuarios') is not null as ok");
  if (!existe.rows[0].ok) await q(`create schema if not exists contas;
    create table if not exists contas.usuarios (
      id serial primary key,
      login text unique not null,
      senha_hash text not null,
      chave_hash text unique,
      schema text unique,
      criado_em timestamptz not null default now()
    );
    create table if not exists contas.controle (id text primary key, value text not null);
    alter table contas.usuarios enable row level security;
    alter table contas.controle enable row level security;`);
  // primeira conta: o dono original (APP_USER), com os dados que já estavam no schema zap
  const { APP_USER, APP_PASS, API_KEY } = process.env;
  const r = await q('select count(*)::int as n from contas.usuarios');
  if (r.rows[0].n === 0 && APP_USER && APP_PASS) {
    await q("insert into contas.usuarios (login, senha_hash, chave_hash, schema) values ($1, $2, $3, 'zap')",
      [APP_USER.toLowerCase(), await hashSenha(APP_PASS), API_KEY ? hashChave(API_KEY) : null]);
    console.log(`conta inicial "${APP_USER}" criada com os dados existentes`);
  }
}

// Contas criadas antes da coluna `archived` (22/12/2026): acrescenta a coluna e refaz a visão.
// O schema `zap` em produção é do administrador do banco, então lá isso foi feito por migração.
export async function atualizarSchemas() {
  const visao = /create or replace view zap\.chat_view[\s\S]*?;/.exec(readFileSync(new URL('./docs/schema.sql', import.meta.url), 'utf8'))[0];
  for (const u of await todas()) {
    const tem = await q("select 1 from pg_attribute where attrelid = to_regclass($1) and attname = 'archived' and not attisdropped", [u.schema + '.chat_view']);
    if (tem.rows.length) continue;
    const cli = await pool.connect();
    try {
      await cli.query('begin');
      await cli.query(`alter table ${u.schema}.chats add column if not exists archived boolean not null default false`);
      await cli.query(visao.replace(/\bzap\./g, u.schema + '.'));
      await cli.query('commit');
      console.log(`banco atualizado: ${u.schema}`);
    } catch (e) {
      await cli.query('rollback').catch(() => {});
      console.error(`não deu para atualizar o schema ${u.schema}:`, e.message);
    } finally { cli.release(); }
  }
}

export const LOGIN_VALIDO = /^[a-z0-9_.-]{3,30}$/;

// Cria a conta e o schema dela (tabelas iguais às do schema zap). Devolve { usuario, chave }.
// `max`: limite de contas, conferido com a vez reservada no banco (dois cadastros juntos não passam do limite).
export async function criarConta(login, senha, max = Infinity) {
  login = String(login || '').trim().toLowerCase();
  if (!LOGIN_VALIDO.test(login)) throw Object.assign(new Error('usuário: 3 a 30 letras minúsculas, números, ponto, _ ou -'), { status: 400 });
  if (String(senha || '').length < 8) throw Object.assign(new Error('a senha precisa ter pelo menos 8 caracteres'), { status: 400 });
  const chave = novaChave(), hash = await hashSenha(senha);
  const cli = await pool.connect();
  try {
    await cli.query('begin');
    await cli.query("select pg_advisory_xact_lock(hashtext('zap-simples:cadastro'))");
    const total = (await cli.query('select count(*)::int as n from contas.usuarios')).rows[0].n;
    if (total >= max) throw Object.assign(new Error(`limite de ${max} contas atingido`), { status: 403 });
    const r = await cli.query('insert into contas.usuarios (login, senha_hash, chave_hash) values ($1, $2, $3) on conflict (login) do nothing returning id',
      [login, hash, hashChave(chave)]);
    if (!r.rows[0]) throw Object.assign(new Error('esse usuário já existe'), { status: 409 });
    const id = r.rows[0].id;
    const schema = `zap_u${id}`;
    // só a parte das tabelas de uma conta (o arquivo continua com a parte de administração, que não é para o app)
    const ddl = readFileSync(new URL('./docs/schema.sql', import.meta.url), 'utf8')
      .split('-- ====')[0]
      .replace('create schema if not exists zap;', `create schema ${schema};`)
      .replace(/\bzap\./g, schema + '.');
    await cli.query(ddl);
    await cli.query('update contas.usuarios set schema = $2 where id = $1', [id, schema]);
    await cli.query('commit');
    return { usuario: { id, login, schema }, chave };
  } catch (e) {
    await cli.query('rollback').catch(() => {});
    throw e;
  } finally {
    cli.release();
  }
}

export async function porLogin(login) {
  const r = await q('select id, login, senha_hash, schema from contas.usuarios where login = $1', [String(login || '').trim().toLowerCase()]);
  return r.rows[0] || null;
}
// caches curtos para não ir ao banco em toda chamada (cookie ou chave de API)
const cacheId = new Map();
const cacheChave = new Map();
export async function porId(id) {
  const c = cacheId.get(id);
  if (c && Date.now() - c.em < 60_000) return c.u;
  const r = await q('select id, login, schema from contas.usuarios where id = $1', [id]);
  const u = r.rows[0] || null;
  if (u) cacheId.set(id, { u, em: Date.now() });
  return u;
}
export async function porChave(chave) {
  if (!chave) return null;
  const h = hashChave(chave);
  const c = cacheChave.get(h);
  if (c && Date.now() - c.em < 60_000) return c.u;
  const r = await q('select id, login, schema from contas.usuarios where chave_hash = $1', [h]);
  const u = r.rows[0] || null;
  cacheChave.set(h, { u, em: Date.now() });
  return u;
}
export async function trocarChave(id) {
  const chave = novaChave();
  await q('update contas.usuarios set chave_hash = $2 where id = $1', [id, hashChave(chave)]);
  cacheChave.clear();
  return chave;
}
export async function todas() {
  return (await q('select id, login, schema from contas.usuarios where schema is not null order by id')).rows;
}
export async function totalContas() {
  return (await q('select count(*)::int as n from contas.usuarios')).rows[0].n;
}
// Exclui a conta e TODOS os dados dela (o schema inteiro). A conta original (schema zap) não pode ser excluída.
export async function excluirConta(u) {
  if (u.schema === 'zap') throw Object.assign(new Error('a conta principal não pode ser excluída'), { status: 400 });
  if (!/^zap_u\d+$/.test(u.schema)) throw new Error('schema inválido');
  await q(`drop schema if exists ${u.schema} cascade`);
  await q('delete from contas.usuarios where id = $1', [u.id]);
  cacheChave.clear();
  cacheId.clear();
}
