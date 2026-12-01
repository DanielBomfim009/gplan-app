-- =====================================================================
--  Controle Financeiro v2.4  -  pagamento e recebimento parcial
--  Rode UMA vez, inteiro, no SQL Editor (depois do 2.1 e do 2.3).
--  Pode rodar de novo sem estragar nada. Não mexe em nenhum lançamento.
--
--  No app, pagar uma parte divide o lançamento em dois: a parte paga
--  (id terminado em _parcial_...) e o que falta (o original, com o valor
--  menor). Este SQL só ajusta os textos:
--    - Atividade recente: "pagou uma parte" / "recebeu uma parte"
--      (e não registra o "alterou" do que falta, que é a mesma ação);
--    - aviso no celular: "Daniel pagou uma parte · Hugo · R$ 400,00 ·
--      faltam R$ 600,00" (um aviso só, em vez de "lançou" + "alterou").
-- =====================================================================

-- 1) Atividade recente
create or replace function public.registrar_historico()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  acao_ text;
  desc_ text;
  val_ numeric;
  item_ text;
begin
  if current_setting('gplan.silencio', true) = 'on' then
    return null;
  end if;
  if tg_op = 'DELETE' then r := old; else r := new; end if;

  if tg_table_name = 'lancamentos' then
    item_ := r.id;
    desc_ := r.description;
    val_ := r.amount;
    if tg_op = 'INSERT' and r.id like '%\_parcial\_%' then
      acao_ := case when r.type = 'income' then 'recebeu parte' else 'pagou parte' end;
    elsif tg_op = 'INSERT' then
      acao_ := 'criou';
    elsif tg_op = 'DELETE' then
      acao_ := 'excluiu';
    elsif new.status is distinct from old.status then
      acao_ := case when new.status = 'paid' then 'pagou' else 'reabriu' end;
    elsif new.amount < old.amount
      and exists (select 1 from public.lancamentos p where p.id like r.id || '\_parcial\_%' and p.created_at = now()) then
      return null; -- é o "que falta" de um pagamento parcial: a parte paga já foi registrada
    else
      acao_ := 'alterou';
    end if;
  else
    item_ := r.id;
    desc_ := r.title;
    val_ := r.current;
    acao_ := case tg_op when 'INSERT' then 'criou meta' when 'DELETE' then 'excluiu meta' else 'alterou meta' end;
  end if;

  insert into public.historico (casa_id, user_id, acao, tabela, item_id, descricao, valor)
  values (r.casa_id, auth.uid(), acao_, tg_table_name, item_, left(coalesce(desc_, ''), 120), val_);

  if random() < 0.01 then
    delete from public.historico h where h.casa_id = r.casa_id and h.criado_em < now() - interval '180 days';
  end if;
  return null;
end;
$$;

-- 2) Aviso no celular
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
  else
    select count(*) into n from antigos;
    if n = 0 then return null; end if;
    select * into r from antigos order by date, id limit 1;
  end if;

  autor := coalesce(auth.uid(), r.updated_by, r.created_by);
  quem := public.primeiro_nome(autor);
  tipo := case when r.type = 'income' then 'uma receita' else 'uma despesa' end;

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
select 'atividade com parcial' as item,
       case when pg_get_functiondef('public.registrar_historico'::regproc) like '%pagou parte%' then 'ok' else 'FALTA' end as valor
union all
select 'aviso com parcial',
       case when pg_get_functiondef('public.avisar_lancamentos'::regproc) like '%pagou uma parte%' then 'ok' else 'FALTA' end;
