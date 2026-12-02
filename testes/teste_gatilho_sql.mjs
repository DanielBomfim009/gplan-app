// Testa os gatilhos do banco num Postgres de verdade (PGlite), antes de entregar SQL.
// Uso: npm i @electric-sql/pglite@0.2.17 (numa pasta fora do repo) e rode com NODE_PATH apontando para ela.
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
const V2 = 'C:/Users/daniel.bomfim/Gplan/GplanControleFinanceiro/gplan-app/v2/';
const sql26 = readFileSync(V2 + 'supabase_v2_6_fatura.sql', 'utf8');
const fn26 = sql26.slice(sql26.indexOf('create or replace function public.avisar_lancamentos()'), sql26.indexOf('$$;', sql26.indexOf('create or replace function public.avisar_lancamentos()')) + 3);
const sql26b = readFileSync(V2 + 'supabase_v2_6b_corrige_avisos.sql', 'utf8');

const db = new PGlite();
await db.exec(`
create schema auth;
create function auth.uid() returns uuid language sql as $$ select null::uuid $$;
create table public.contas (id text, casa_id uuid, name text, dia_fechamento smallint, dia_vencimento smallint);
create table public.lancamentos (id text primary key, casa_id uuid, type text, amount numeric, description text, date date, data_pagamento date,
  category text, account_id text, payment_method text, status text, recurring boolean, recurring_id text, created_by uuid, updated_by uuid,
  created_at timestamptz default now(), parcela smallint, parcelas smallint);
create table public.avisos_log (titulo text, corpo text);
create function public.primeiro_nome(u uuid) returns text language sql as $$ select 'Daniel' $$;
create function public.brl(v numeric) returns text language sql as $$ select 'R$ ' || v::text $$;
create function public.enviar_push(p_casa uuid, p_autor uuid, p_alvo uuid, p_titulo text, p_corpo text, p_tag text) returns void
  language sql as $$ insert into public.avisos_log values (p_titulo, p_corpo) $$;
insert into public.contas values ('checking', '00000000-0000-0000-0000-000000000001', 'Conta Principal', null, null),
  ('nub', '00000000-0000-0000-0000-000000000001', 'Nubank', 3, 10);
`);
const T = `
create trigger trg_avisar_lanc_ins after insert on public.lancamentos
referencing new table as novos for each statement execute function public.avisar_lancamentos();
create trigger trg_avisar_lanc_upd after update on public.lancamentos
referencing old table as antigos new table as novos for each statement execute function public.avisar_lancamentos();
create trigger trg_avisar_lanc_del after delete on public.lancamentos
referencing old table as antigos for each statement execute function public.avisar_lancamentos();`;
const C = `'00000000-0000-0000-0000-000000000001'`;
const row = (id, desc, amount, status, acc = 'checking', type = 'expense') =>
  `('${id}', ${C}, '${type}', ${amount}, '${desc}', '2026-12-05', null, 'other', '${acc}', 'pix', '${status}', false, null, null, null)`;
const COLS = '(id, casa_id, type, amount, description, date, data_pagamento, category, account_id, payment_method, status, recurring, recurring_id, created_by, updated_by)';
let falhas = 0;
async function tenta(nome, sql) {
  try { await db.exec(sql); console.log('  OK    ', nome); return true; }
  catch (e) { console.log('  ERRO  ', nome, '->', e.message); return false; }
}

console.log('== SQL 2.6 (arquivo atual, já corrigido)');
await db.exec(fn26 + T);
const a = await tenta('lançar 1', `insert into public.lancamentos ${COLS} values ${row('x1', 'Teste', 10, 'pending')}`);
const b = await tenta('alterar (marcar pago)', `insert into public.lancamentos ${COLS} select * from (values ${row('x2', 'Teste2', 10, 'pending')}) v`);
if (!a) falhas++;

console.log('== Com o SQL 2.6b (correção)');
await db.exec(sql26b);
await db.exec('delete from public.avisos_log');
const passos = [
  ['lançar 1', `insert into public.lancamentos ${COLS} values ${row('a1', 'Aluguel', 2300, 'pending')}`, 'lançou uma despesa'],
  ['lançar vários', `insert into public.lancamentos ${COLS} values ${row('a2', 'Água', 62, 'pending')}, ${row('a3', 'Luz', 250, 'pending')}`, 'lançou 2 lançamentos'],
  ['marcar pago 1', `update public.lancamentos set status = 'paid' where id = 'a1'`, 'pagou'],
  ['alterar vários', `update public.lancamentos set amount = amount + 1 where id in ('a2', 'a3')`, 'alterou 2 lançamentos'],
  ['compras no cartão', `insert into public.lancamentos ${COLS} values ${row('c1', 'Mercado', 120, 'pending', 'nub')}, ${row('c2', 'Posto', 80, 'pending', 'nub')}`, 'lançou 2'],
  ['pagar fatura', `update public.lancamentos set status = 'paid' where id in ('c1', 'c2')`, 'pagou a fatura Nubank'],
  ['parcial', `insert into public.lancamentos ${COLS} values ${row('a2_parcial_k', 'Água', 30, 'paid')}`, 'pagou uma parte'],
  ['excluir 1', `delete from public.lancamentos where id = 'a1'`, 'excluiu uma despesa'],
  ['excluir vários', `delete from public.lancamentos where id in ('a2', 'a3', 'c1', 'c2')`, 'excluiu 4 lançamentos'],
];
for (const [nome, sql, espera] of passos) {
  await db.exec('delete from public.avisos_log');
  const ok = await tenta(nome, sql);
  const log = (await db.query('select titulo, corpo from public.avisos_log')).rows;
  const txt = log.map(l => `${l.titulo} | ${l.corpo}`).join(' / ');
  const bate = ok && txt.includes(espera);
  if (!bate) falhas++;
  console.log(`         aviso: ${txt || '(nenhum)'} ${bate ? '' : '  <-- esperava ' + espera}`);
}
await db.exec(`select set_config('gplan.silencio', 'on', false)`);
await tenta('silêncio continua valendo', `insert into public.lancamentos ${COLS} values ${row('s1', 'Quieto', 1, 'pending')}`);
console.log(falhas ? `\nFALHAS: ${falhas}` : '\nTUDO OK (gatilho)');
