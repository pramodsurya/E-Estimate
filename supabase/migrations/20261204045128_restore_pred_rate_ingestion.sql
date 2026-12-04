-- Ingestion audit only. SOR_Monthly_Rate remains the sole price table.
create table public.material_rate_document (
 id uuid primary key default gen_random_uuid(),
 source_url text not null unique check (source_url like 'https://www.pred.telangana.gov.in/%'),
 source_label text not null, effective_from date not null, effective_to date,
 sor_year text, pdf_sha256 text, content_sha256 text, content_bytes integer,
 storage_path text, ocr_text text, extracted_rates jsonb not null default '{}'::jsonb,
 status text not null default 'discovered' check (status in ('discovered','downloaded','extracted','approved','ignored','failed','IMPORTED','FAILED','QUARANTINED')),
 status_note text, failure_reason text, discovered_at timestamptz not null default now(),
 downloaded_at timestamptz, extracted_at timestamptz, reviewed_at timestamptz, reviewed_by text,
 first_seen_at timestamptz not null default now(), last_attempt_at timestamptz not null default now(), imported_at timestamptz,
 check (effective_to is null or effective_to >= effective_from)
);
alter table public.material_rate_document enable row level security;
revoke all on public.material_rate_document from public, anon, authenticated;
grant select, insert, update on public.material_rate_document to service_role;
create index material_rate_document_effective_from_idx on public.material_rate_document(effective_from desc);
insert into public.material_rate_document(source_url,source_label,effective_from,effective_to,sor_year,pdf_sha256,content_sha256,storage_path,ocr_text,extracted_rates,status,failure_reason,first_seen_at,last_attempt_at,imported_at)
select distinct on (d->>'source_url')
 d->>'source_url',d->>'source_label',(d->>'effective_from')::date,(d->>'effective_to')::date,
 d->>'sor_year',d->>'pdf_sha256',d->>'pdf_sha256',d->>'storage_path',d->>'ocr_text',coalesce(d->'extracted_rates','{}'::jsonb),
 d->>'status',d->>'failure_reason',coalesce((d->>'first_seen_at')::timestamptz,now()),
 coalesce((d->>'last_attempt_at')::timestamptz,now()),(d->>'imported_at')::timestamptz
from public."SOR_Monthly_Rate" r cross join lateral jsonb_array_elements(coalesce(r.metadata->'documents','[]'::jsonb)) d
where d->>'status'='IMPORTED' and d->>'source_url' like 'https://www.pred.telangana.gov.in/%'
order by d->>'source_url', d->>'last_attempt_at' desc;
-- Atomic publication: validated rates and audit record commit together.
create or replace function public.publish_pred_material_rates(p_document jsonb)
returns void language plpgsql security invoker set search_path = '' as $fn$
declare
 v_start date := (p_document->>'effective_from')::date;
 v_year text := p_document->>'sor_year';
 v_source text := p_document->>'source_url';
 v_rates jsonb := p_document->'extracted_rates';
 v_code text; v_recipe text; v_rate numeric; v_prior numeric; v_next date;
 v_doc public.material_rate_document%rowtype;
begin
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('pred_material_rate_publication'));
 if v_start is null or v_source is null or v_source not like 'https://www.pred.telangana.gov.in/%'
    or (p_document->>'status') is distinct from 'IMPORTED'
    or coalesce(p_document->>'pdf_sha256','') !~ '^[0-9a-f]{64}$'
    or coalesce(p_document->>'storage_path','') = ''
    or v_year is null or v_year !~ '^[0-9]{4}-[0-9]{2}$'
    or not exists (select 1 from public."SOR_Year" where year=v_year)
    or jsonb_typeof(v_rates) is distinct from 'object' then
   raise exception 'Invalid PRED document, PDF evidence, or SOR year';
 end if;
 if (select count(*) from jsonb_object_keys(v_rates)) <> 7 then raise exception 'Expected seven rates'; end if;
 for v_code,v_recipe in select * from (values
  ('CEM_OPC43','SOR-P01-T01-G0001-V001'),('CEM_PPC','SOR-P01-T01-G0001-V002'),
  ('CEM_PSC','SOR-P01-T01-G0001-V003'),('STEEL_STRUCT_SEC','SOR-P01-T01-R0063'),
  ('STEEL_STRUCT_PLATE','SOR-P01-T01-R0064'),('STEEL_TMT_A','SOR-P01-T01-G0004-V001'),
  ('STEEL_TMT_B','SOR-P01-T01-R0097')) m(code,recipe)
 loop
   if jsonb_typeof(v_rates->v_code) is distinct from 'number' then raise exception 'Missing or nonnumeric rate: %',v_code; end if;
   v_rate := (v_rates->>v_code)::numeric;
   if v_rate<>trunc(v_rate) or v_rate < (case when v_code like 'CEM_%' then 2000 when v_code like 'STEEL_TMT_%' then 30000 else 20000 end)
     or v_rate > (case when v_code like 'CEM_%' then 10000 else 120000 end) then
     raise exception 'Implausible PRED rate for %',v_code;
   end if;
   if not exists (select 1 from public."SOR_Recipie" where recipe_code=v_recipe and unit='tonne') then
     raise exception 'Current SOR binding not found: %',v_recipe;
   end if;
   if exists(select 1 from public."SOR_Monthly_Rate" where recipe_code=v_recipe and effective_from=v_start
      and (rate<>v_rate or year<>v_year or coalesce(metadata->>'unit','')<>'tonne')) then
     raise exception 'Conflicting existing circular for % on %; review required',v_code,v_start;
   end if;
   select rate into v_prior from public."SOR_Monthly_Rate"
   where recipe_code=v_recipe and effective_from<v_start and metadata->>'unit'='tonne'
   order by effective_from desc limit 1;
   if v_prior>0 and abs(v_rate-v_prior)/v_prior>0.35 then raise exception 'Rate movement exceeds 35%% for %',v_code; end if;
   select min(effective_from) into v_next from public."SOR_Monthly_Rate"
   where recipe_code=v_recipe and effective_from>v_start;
   if not exists(select 1 from public."SOR_Monthly_Rate" where recipe_code=v_recipe and effective_from=v_start) then
     update public."SOR_Monthly_Rate" set effective_to=v_start-1
     where recipe_code=v_recipe and effective_from<v_start and (effective_to is null or effective_to>=v_start);
     insert into public."SOR_Monthly_Rate"(recipe_code,resource_code,year,effective_from,effective_to,rate,source,metadata)
     values(v_recipe,null,v_year,v_start,v_next-1,v_rate,
       'PRED steel/cement circular '||(p_document->>'source_label')||': '||v_source,
       jsonb_build_object('unit','tonne','source_url',v_source,'pdf_sha256',p_document->>'pdf_sha256','storage_path',p_document->>'storage_path','legacy_material_code',v_code));
   end if;
 end loop;
 v_doc := jsonb_populate_record(null::public.material_rate_document,p_document);
 insert into public.material_rate_document(source_url,source_label,effective_from,effective_to,sor_year,pdf_sha256,content_sha256,storage_path,ocr_text,extracted_rates,status,failure_reason,last_attempt_at,imported_at)
 values(v_doc.source_url,v_doc.source_label,v_doc.effective_from,v_doc.effective_to,v_doc.sor_year,v_doc.pdf_sha256,v_doc.pdf_sha256,v_doc.storage_path,v_doc.ocr_text,v_doc.extracted_rates,'IMPORTED',null,now(),now())
 on conflict(source_url) do update set source_label=excluded.source_label,effective_from=excluded.effective_from,effective_to=excluded.effective_to,
 sor_year=excluded.sor_year,pdf_sha256=excluded.pdf_sha256,content_sha256=excluded.content_sha256,storage_path=excluded.storage_path,
 ocr_text=excluded.ocr_text,extracted_rates=excluded.extracted_rates,status='IMPORTED',failure_reason=null,last_attempt_at=now(),imported_at=now();
end;
$fn$;
revoke all on function public.publish_pred_material_rates(jsonb) from public, anon, authenticated;
grant execute on function public.publish_pred_material_rates(jsonb) to service_role;
grant select, insert, update on public."SOR_Monthly_Rate" to service_role;
notify pgrst,'reload schema';
