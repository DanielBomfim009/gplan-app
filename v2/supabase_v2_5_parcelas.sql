-- =====================================================================
--  Controle Financeiro v2.5  -  parcelamento numerado (1/4, 2/4 ... 4/4)
--  Rode UMA vez, inteiro, no SQL Editor. Pode rodar de novo sem estragar.
--
--  1) Cria as colunas parcela e parcelas nos lançamentos.
--  2) Numera as séries que já existem e têm fim: Perfume, Caixa Daniel,
--     Iderburque e Celular Felipe (pela ordem das datas, contando só o
--     que está no app). As contas fixas (aluguel, água...) ficam sem número.
--  Não manda avisos para ninguém.
-- =====================================================================
begin;

select set_config('gplan.silencio', 'on', true);

alter table public.lancamentos add column if not exists parcela smallint;
alter table public.lancamentos add column if not exists parcelas smallint;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'lancamentos_parcela_check') then
    alter table public.lancamentos add constraint lancamentos_parcela_check check (
      (parcela is null and parcelas is null)
      or (parcelas between 1 and 120 and parcela between 1 and parcelas)
    );
  end if;
end;
$$;

comment on column public.lancamentos.parcela is 'Número desta parcela (1, 2, 3...). Vazio = não é parcelado.';
comment on column public.lancamentos.parcelas is 'Total de parcelas do parcelamento. Vazio = não é parcelado.';

-- Numera as séries que já existem (só as que ainda não têm número)
with series as (
  select distinct l.recurring_id
    from public.lancamentos l
   where l.type = 'expense'
     and l.recurring_id is not null
     and l.description in ('Perfume', 'Caixa Daniel', 'Iderburque', 'Celular Felipe')
     and l.date >= '2026-12-01'
),
numerada as (
  select l.id,
         row_number() over (partition by l.recurring_id order by l.date, l.id) as n,
         count(*) over (partition by l.recurring_id) as total
    from public.lancamentos l
   where l.recurring_id in (select recurring_id from series)
     and l.id not like '%\_parcial\_%'
)
update public.lancamentos l
   set parcela = numerada.n, parcelas = numerada.total
  from numerada
 where l.id = numerada.id
   and l.parcelas is null
   and numerada.total between 1 and 120;

select set_config('gplan.silencio', 'off', true);
commit;

-- Conferência (só mostra)
select l.description as conta,
       min(l.parcelas) as total_de_parcelas,
       string_agg(l.parcela || '/' || l.parcelas || ' em ' || to_char(l.date, 'MM/YY'), ', ' order by l.date) as parcelas
  from public.lancamentos l
 where l.parcelas is not null
 group by l.recurring_id, l.description
 order by l.description;
