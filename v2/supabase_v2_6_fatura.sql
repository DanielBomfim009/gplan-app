-- =====================================================================
--  Controle Financeiro v2.6  -  fatura do cartão
--  Rode UMA vez, inteiro, no SQL Editor. Pode rodar de novo sem estragar.
--  Não mexe em nenhum lançamento.
--  (02/12: corrigido; a 1ª versão recusava lançar e excluir; quem já rodou, rode o 2.6b)
--    1) Carteiras ganham "fecha dia" e "vence dia" (só usados nos cartões).
--    2) Aviso no celular: "Daniel pagou a fatura Nubank · 8 compras · R$ ..."
--       em vez de "alterou 8 lançamentos".
-- =====================================================================

alter table public.contas add column if not exists dia_fechamento smallint;
alter table public.contas add column if not exists dia_vencimento smallint;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'contas_dias_fatura_check') then
    alter table public.contas add constraint contas_dias_fatura_check check (
      (dia_fechamento is null or dia_fechamento between 1 and 31)
      and (dia_vencimento is null or dia_vencimento between 1 and 31)
    );
  end if;
end;
$$;

comment on column public.contas.dia_fechamento is 'Cartão de crédito: dia em que a fatura fecha.';
comment on column public.contas.dia_vencimento is 'Cartão de crédito: dia em que a fatura vence.';

-- Aviso no celular (mesma função do SQL 2.4, agora com a fatura)
create or replace function public.avisar_lancamentos()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer := 0;
  r record;
  a record;
  autor uuid;
  quem text;
  tipo text;
  titulo text;
  corpo text;
  falta numeric;
  conta_nome text;
  total numeric;
  fatura boolean := false;
begin
  if current_setting('gplan.silencio', true) = 'on' then return null; end if;

  if tg_op = 'INSERT' then
    select count(*) into n from novos;
    if n = 0 then return null; end if;
    select * into r from novos order by date, id limit 1;
  elsif tg_op = 'UPDATE' then
    select count(*) into n from novos;
    if n = 0 then return null; end if;
    select * into r from novos order by date, id limit 1;
    select * into a from antigos where id = r.id limit 1;
    -- o "que falta" de um pagamento parcial: o aviso sai pela parte paga
    if n = 1 and a.status is not distinct from r.status and r.amount < a.amount
       and exists (select 1 from public.lancamentos p where p.id like r.id || '\_parcial\_%' and p.created_at = now()) then
      return null;
    end if;
    -- fatura do cartão paga de uma vez: várias compras do mesmo cartão de "a pagar" para "pago"
    -- (fica AQUI dentro: "novos" e "antigos" só existem juntos na alteração)
    if n > 1 then
      select (not exists (select 1 from novos x where x.status <> 'paid'))
             and (not exists (select 1 from antigos x where x.status <> 'pending'))
             and (select count(distinct x.account_id) from novos x) = 1,
             (select sum(x.amount) from novos x)
        into fatura, total;
    end if;
  else
    select count(*) into n from antigos;
    if n = 0 then return null; end if;
    select * into r from antigos order by date, id limit 1;
  end if;

  autor := coalesce(auth.uid(), r.updated_by, r.created_by);
  quem := public.primeiro_nome(autor);
  tipo := case when r.type = 'income' then 'uma receita' else 'uma despesa' end;

  if coalesce(fatura, false) then
    select c.name into conta_nome from public.contas c
     where c.id = r.account_id and c.casa_id = r.casa_id and c.dia_fechamento is not null and c.dia_vencimento is not null;
    if conta_nome is not null then
      perform public.enviar_push(r.casa_id, autor, null, quem || ' pagou a fatura ' || conta_nome,
        n || ' compras · ' || public.brl(total), 'fatura-' || r.account_id || '-' || coalesce(r.data_pagamento, r.date));
      return null;
    end if;
  end if;

  if tg_op = 'INSERT' and n = 1 and r.id like '%\_parcial\_%' then
    select l.amount into falta from public.lancamentos l where l.id = split_part(r.id, '_parcial_', 1);
    titulo := quem || case when r.type = 'income' then ' recebeu uma parte' else ' pagou uma parte' end;
    corpo := r.description || ' · ' || public.brl(r.amount) || case when falta is not null then ' · faltam ' || public.brl(falta) else '' end;
  elsif n > 1 then
    titulo := quem || case tg_op when 'INSERT' then ' lançou ' when 'DELETE' then ' excluiu ' else ' alterou ' end || n || ' lançamentos';
    corpo := r.description || ' e outros';
  elsif tg_op = 'INSERT' then
    titulo := quem || ' lançou ' || tipo;
    corpo := r.description || ' · ' || public.brl(r.amount) || ' · ' || to_char(coalesce(r.data_pagamento, r.date), 'DD/MM');
  elsif tg_op = 'DELETE' then
    titulo := quem || ' excluiu ' || tipo;
    corpo := r.description || ' · ' || public.brl(r.amount);
  elsif a.status is distinct from r.status then
    titulo := quem || case when r.status = 'paid' then (case when r.type = 'income' then ' recebeu' else ' pagou' end) else ' reabriu' end;
    corpo := r.description || ' · ' || public.brl(r.amount);
  else
    titulo := quem || ' alterou ' || tipo;
    corpo := r.description || ' · ' || public.brl(r.amount) || ' · ' || to_char(coalesce(r.data_pagamento, r.date), 'DD/MM');
  end if;

  perform public.enviar_push(r.casa_id, autor, null, titulo, corpo, case when n > 1 then 'lanc-varios' else 'lanc-' || r.id end);
  return null;
end;
$$;

-- Conferência (só mostra)
select 'colunas da fatura' as item,
       case when exists (select 1 from information_schema.columns
                          where table_schema = 'public' and table_name = 'contas' and column_name = 'dia_vencimento')
            then 'ok' else 'FALTA' end as valor
union all
select 'aviso da fatura',
       case when pg_get_functiondef('public.avisar_lancamentos'::regproc) like '%pagou a fatura%' then 'ok' else 'FALTA' end;
