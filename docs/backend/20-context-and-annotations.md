# P6 — Контекстні матеріали та анотації

Матеріал — джерело довідкової інформації для людини або ШІ. Він зберігається окремо від Typst resources, тому `#image(...)` його не бачить і у PDF він автоматично не потрапляє. Зображення для PDF, як раніше, завантажуються через `/uploads` і `attachFile`.

## Мінімальний сценарій у Swagger

1. `POST /projects/:p/material-versions`, multipart `file`: TXT/MD/CSV/PDF/XLSX. Відповідь містить `versionId`; upload ще не змінює документ.
2. `POST /projects/:p/changes` з актуальним `baseRevisionId` та `Idempotency-Key`: `{"baseRevisionId":456,"operations":[{"type":"attachMaterial","versionId":123}]}`. Сталий `materialId` дорівнює ID першої прикріпленої версії.
3. `GET /projects/:p/material-versions/123`: дочекатися `ready` або `failed`. Потрібен запущений `npm run worker:extract:dev` (після build — `npm run worker:extract`).
4. `GET /projects/:p/materials/:materialId?revisionId=…`: статус і chunks із provenance. `offset` — індекс chunk, `limit` — 1–10. Використовуйте повернений `nextOffset`.
5. `POST /projects/:p/materials/search` з `{"query":"факт","revisionId":456,"limit":20}`: matches з material/version/hash і page/sheet/row/line. Для продовження передайте `materialId` та `offset` із `nextCursor`, зберігши revisionId.
6. Для заміни повторити upload і застосувати `{"type":"replaceMaterial","materialId":123,"versionId":124}`. `removeMaterial` приймає materialId. Старі ревізії зберігають старі bytes; diff показує added/deleted/replaced/renamed, restore відновлює посилання.

`GET /projects/:p/materials` і `/state` повертають metadata поточної/вибраної ревізії; `/materials/:materialId/download?revisionId=…` — оригінал. Невдалий extraction не блокує прикріплення, скачування чи компіляцію. PDF без текстового шару має `NO_TEXT_LAYER`; OCR не виконується.

## Анотації

`POST /projects/:p/annotations` створює коментар до точної цитати:

```json
{
  "revisionId": 456,
  "anchor": {
    "fileId": 5,
    "start": 0,
    "end": 5,
    "quote": "hello",
    "prefix": "",
    "suffix": " world"
  },
  "body": "Уточнити вступ"
}
```

`start/end` — нульові UTF-16 offsets, end не включається. Quote та сусідній контекст мають збігатися з вибраною ревізією. Не можна розрізати surrogate pair; anchor посилається на вже наявний файл базової ревізії.

`GET /projects/:p/annotations?revisionId=…` повертає live коментарі та обчислену позицію у вибраному документі. `status` (active/resolved) — стан обговорення; `position.state` — стан прив’язки: attached / outdated (цитату втрачено або збіг неоднозначний) / orphaned (файла немає). Rename зберігає fileId. Незмінений hash зберігає точний range; після змін пошук quote/context переносить лише однозначну прив’язку. Restore повертає цитату й прив’язку, проте не відкочує статус/текст самих коментарів.

`PATCH /annotations/:id` потребує `expectedAnnotationVersion` і дозволяє body/status; для ручного reanchor передайте одночасно revisionId та повний anchor. `DELETE` також потребує expectedAnnotationVersion у JSON body. Конкурентна правка повертає `ANNOTATION_VERSION_CONFLICT` (409). Коментарі не створюють окремих ревізій документа.

## Пропозиції та MCP

Матеріали й анотації використовують той самий changes/proposal pipeline: attachMaterial, replaceMaterial, removeMaterial, createAnnotation (anchor/body), resolveAnnotation (annotationId/expectedAnnotationVersion). Позиції createAnnotation перевіряються відносно baseRevisionId; вміст нового файла в тому самому batch ще не можна анотувати.

Review candidate містить матеріали та operations; `/proposals/:id/materials/:materialId` і `/download` (query `version`) дозволяють прочитати витяг/оригінал до прийняття; diff містить `materials` і `annotationOperations`. Validation для material/annotation-only — `not_required`. Acceptance повторно перевіряє версії анотацій і атомарно застосовує весь batch. Ідемпотентний replay не дублює коментар. Annotation-only acceptance залишає ту саму accepted revision.

MCP: `stage_material` (до 512 KiB inline), `get_material_version`, `list_materials`, `read_material`, `search_materials`, `read_proposal_material`, `list_annotations`. Upload вимагає `uploads:stage` + `context:read`; матеріали — `context:read`; анотації — новий `annotations:read` + `documents:read`. Усі правки MCP залишаються proposal з `changes:propose` та відповідними read scopes; застосування — web-only. Старим OAuth grants новий scope автоматично не додається.

## Зберігання та обмеження

Три таблиці: `material_versions` (immutable bytes metadata + extraction job/result), `snapshot_materials` (посилання snapshot → material/version/name), `annotations` (live коментар, source revision/hash, anchor та optimistic version). Для сталого ID матеріалу використовується перша MaterialVersion; окрема таблиця identities не потрібна. Складені FK не дозволяють прив’язати матеріал, файл або ревізію іншого проєкту. Snapshot hash включає матеріали; canonical serialization порожнього списку лишається сумісною зі старими snapshots. Внутрішній Git зберігає manifest та оригінали `.typstoria/materials/:materialId`; extraction — відновлювана похідна інформація.

Один material ≤10 MiB; snapshot ≤50 матеріалів /128 MiB; owner ≤400 версій /256 MiB включно зі staged та історичними. Версії не мають TTL, оскільки використовуються immutable history/proposals. Коментарів ≤1000 на проєкт, body ≤5000 символів, quote ≤2000, prefix/suffix ≤80.

Extraction працює окремим polling worker через PostgreSQL, без Redis. Claims `SKIP LOCKED`, 60s lease, UUID fencing, recovery після падіння, максимум 3 спроби для тимчасових storage/parser failures. JS parsing — окремий worker thread, heap 128 MiB, timeout 20s, порожній environment.

Для PDF збирається окремий образ командою `docker build -t typstoria-material-pdf:1 deploy/material-pdf`. Воркер запускає тимчасовий контейнер Poppler для кожної спроби. Контейнер отримує PDF через stdin і повертає текст через stdout. Він працює без мережі й монтування хостових файлів, під непривілейованим користувачем, з лімітами часу, CPU, пам’яті та розміру витягу. Один образ використовується через Docker на macOS і Linux. Для чинного Linux systemd-розгортання `MATERIAL_PDF_RUNNER=linux` використовує Bubblewrap, `prlimit` і `pdftotext` на хості.

До 2 MiB тексту /2000 chunks /8000 UTF-16 символів на chunk; PDF ≤100 сторінок; CSV/XLSX ≤20000 рядків; XLSX ≤20 аркушів, ≤2000 ZIP entries, ≤16 MiB expanded XML і ≤4 MiB на entry. Архівні traversal, encryption, macros, external links та XML DTD/entities відхиляються. Формули не виконуються: читається cached value, якщо є. Search — bounded literal case-sensitive, ≤50 matches і 4 MiB work budget за запит, із continuation cursor.

Перевірки: `context-annotations.spec.ts` (PostgreSQL/API, Git, worker recovery, history/restore, proposal atomicity, compile isolation), `material-parser.spec.ts` (TXT/CSV/XLSX/PDF і негативні fixtures), `annotation-policy.spec.ts`, MCP test через офіційний SDK. Під час розгортання застосуйте міграцію `ContextAndAnnotations1795374356483`, зберігши DB/blob/Git backup.
