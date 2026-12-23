-- Estrutura do banco do Zap Simples (Supabase Postgres, schema `zap`).
-- Exportada do banco em produção em 30/11/2026. Só estrutura, sem dados.
-- Para recriar em um banco novo: rode este arquivo inteiro uma vez.

create schema if not exists zap;

-- Sessão do WhatsApp (credenciais e chaves do Baileys) e controles internos:
--   'creds', chaves '<tipo>-<id>'       -> sessão (pg-auth-state.js)
--   'instancia-ativa'                    -> qual instância é a dona da sessão {eu, batida} (wa.js)
--   'arquivadas-lidas'                   -> já releu do WhatsApp quais conversas estão arquivadas (wa.js)
--   'inicio:<jids>'                      -> conversa cujo início o celular já confirmou (server.js)
create table if not exists zap.auth (
  id    text primary key,
  value text not null
);

-- Índice de conversas (sempre salvo): nome, não lidas e a última mensagem para a prévia
create table if not exists zap.chats (
  jid          text primary key,
  name         text,
  is_group     boolean not null default false,
  unread       integer not null default 0,
  last_ts      bigint,
  last_preview text,
  last_type    text,
  last_from_me boolean,
  updated_at   timestamptz not null default now(),
  cached       boolean not null default false, -- true depois que alguém abriu a conversa: passa a guardar as mensagens
  last_key     text,
  last_raw     text,
  archived     boolean not null default false -- arquivada no WhatsApp
);
create index if not exists chats_last_ts_idx on zap.chats (last_ts desc nulls last);

-- Contatos (sempre salvo): nome na agenda, nome do perfil (notify) e nome verificado de empresa
create table if not exists zap.contacts (
  jid           text primary key,
  lid           text,
  pn            text,
  name          text,
  notify        text,
  verified_name text,
  updated_at    timestamptz not null default now()
);
create index if not exists contacts_pn_idx on zap.contacts (pn);
create index if not exists contacts_lid_idx on zap.contacts (lid);

-- LID (@lid) -> telefone (@s.whatsapp.net): a mesma pessoa pode aparecer pelos dois
create table if not exists zap.lid_map (
  lid text primary key,
  pn  text not null
);

-- Mensagens: só das conversas que foram abertas (chats.cached = true)
create table if not exists zap.messages (
  chat_jid   text not null,
  id         text not null,
  from_me    boolean not null,
  sender_jid text,
  push_name  text,
  ts         bigint not null,
  type       text not null,
  body       text,
  raw        text not null, -- mensagem completa do Baileys (JSON com BufferJSON)
  primary key (chat_jid, id)
);
create index if not exists messages_chat_ts_idx on zap.messages (chat_jid, ts desc);

-- Registro de tudo que foi enviado (pela página ou pela API)
create table if not exists zap.send_log (
  id         bigserial primary key,
  sent_at    timestamptz not null default now(),
  via        text not null, -- 'web' ou 'api'
  chat_jid   text not null,
  phone      text,
  text       text not null,
  message_id text
);

-- Conversas com telefone e nome resolvidos (usada por GET /api/chats)
create or replace view zap.chat_view as
select ch.jid, ch.name, ch.is_group, ch.unread, ch.last_ts, ch.last_preview, ch.last_type, ch.last_from_me,
       ch.updated_at, ch.cached, ch.last_key, ch.last_raw,
       coalesce(case when ch.jid like '%@s.whatsapp.net' then split_part(ch.jid, '@', 1) end,
                split_part(lm.pn, '@', 1)) as phone,
       coalesce(ch.name, ct.name, ct.notify, ct.verified_name,
                case when not ch.is_group and ch.last_raw is not null
                      and not coalesce(((ch.last_raw::json -> 'key') ->> 'fromMe')::boolean, false)
                     then ch.last_raw::json ->> 'pushName' end) as display_name,
       ch.archived
from zap.chats ch
left join zap.lid_map lm on lm.lid = ch.jid
left join lateral (
  select c.name, c.notify, c.verified_name from zap.contacts c
  where c.jid = ch.jid or c.jid = lm.pn or c.lid = ch.jid
  order by (c.name is not null) desc, (c.notify is not null) desc
  limit 1
) ct on true;

-- O app acessa direto pelo Postgres (DATABASE_URL), não pela API do Supabase.
-- RLS ligado e sem políticas = a API pública do Supabase (anon/authenticated) não lê nada.
alter table zap.auth     enable row level security;
alter table zap.chats    enable row level security;
alter table zap.contacts enable row level security;
alter table zap.lid_map  enable row level security;
alter table zap.messages enable row level security;
alter table zap.send_log enable row level security;

-- ============================================================================
-- Contas (várias pessoas). Rodado como administrador do banco (migração contas_multiusuario).
-- Cada conta nova ganha um schema zap_u<id> com as mesmas tabelas acima; quem cria é o app,
-- trocando "zap." pelo nome do schema neste arquivo (ver contas.js). A conta original usa o schema zap.
-- ============================================================================
grant create on database postgres to zap_app; -- o app cria os schemas das contas novas
create schema if not exists contas;
create table if not exists contas.usuarios (
  id serial primary key,
  login text unique not null,
  senha_hash text not null,   -- scrypt
  chave_hash text unique,     -- sha256 da chave de API (a chave só aparece uma vez)
  schema text unique,
  criado_em timestamptz not null default now()
);
-- 'instancia-ativa': qual instância do servidor é a dona das conexões (deploy sem disputa)
create table if not exists contas.controle (id text primary key, value text not null);
alter table contas.usuarios enable row level security;
alter table contas.controle enable row level security;
grant usage on schema contas to zap_app;
grant select, insert, update, delete on contas.usuarios, contas.controle to zap_app;
grant usage, select on sequence contas.usuarios_id_seq to zap_app;
revoke all on schema contas from anon, authenticated;
