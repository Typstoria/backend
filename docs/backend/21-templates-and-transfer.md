# P7 — Шаблони, поширення та ZIP

Шаблон — незалежний незмінний знімок файлів конкретної прийнятої ревізії. Кожен `POST /projects/:p/template-versions` створює окрему TemplateVersion з новим числовим `id`; додаткового mutable template/head/version graph немає. Власник може створити наступну версію повторним POST. Копія завжди є новим приватним проєктом з ревізією №1, новими file/material IDs та blob references свого власника. Зміни чи видалення оригіналу не змінюють шаблон або вже створені копії.

## Короткий сценарій у Swagger

1. `GET /templates/system` — вбудовані шаблони `blank`, `article`, `report`, `bug-report`. `GET /templates/system/:key` показує склад; `POST /templates/system/:key/copy` з `{ "title": "Моя стаття" }` і `Idempotency-Key` створює проєкт. Перегляд публічний, копіювання потребує web Bearer перевіреного користувача.
2. Підготувати свій проєкт, взяти accepted `revisionId` зі `/state` та викликати `POST /projects/:p/template-versions`:

```json
{
  "title": "Мій шаблон",
  "description": "Основа для наступних документів",
  "revisionId": 123,
  "includeContext": false,
  "includeAnnotations": false
}
```

3. `GET /templates/:id` — preview, `GET /templates/:id/file?path=main.typ` — bytes конкретного файла, `/download` — ZIP. `POST /templates/:id/copy` з `{}` або новим title та `Idempotency-Key` — незалежна копія. `GET /templates` — власні версії; `DELETE /templates/:id` видаляє версію та її shares, зберігаючи готові копії.
4. `POST /templates/:id/shares` з `{ "expiresInDays": 7 }` повертає `token` (показується один раз), `id` та `shareUrl`. У preview/download/file/copy на `/template-shares` передати token у заголовку **X-Template-Share**. Публічний `GET /template-shares/preview` відкриває тільки дозволений зафіксований знімок. `POST /template-shares/copy` потребує також власного web Bearer, `Idempotency-Key` та body `{}`. Чужий projectId через share не відкривається.
5. `DELETE /templates/:id/shares/:shareId` одразу відкликає посилання. Неправильний, прострочений та відкликаний token однаково повертають 404; попередня успішна копія лишається доступною отримувачу. Список `/templates/:id/shares` повертає лише metadata, без secrets.
6. `GET /projects/:p/export?profile=document&revisionId=123` — ZIP джерел, ресурсів і entrypoint. `profile=project` додає текст контексту й матеріали. Параметр `includeAnnotations=true` у цьому профілі додає коментарі до тексту. `POST /projects/import`, multipart поля `file` (ZIP), `title` і необов’язкове `entrypoint`, плюс `Idempotency-Key`, атомарно створює новий проєкт. Для ZIP без manifest із кількома `.typ` повертається `ENTRYPOINT_REQUIRED` зі списком кандидатів; повторити з вибраним entrypoint.

Share URL має вигляд `PUBLIC_WEB_URL/templates/shared#<token>`: frontend читає fragment і передає секрет заголовком, а не query/path. Frontend-сторінка відкриття посилання — окрема інтеграція; усі backend-операції доступні у Swagger. Копіювання та імпорт — web-only; OAuth MCP credentials не отримують прямого запису в обхід proposals.

Для обкладинки клієнт завантажує `/templates/system/:key/cover-source`, `/templates/:id/cover-source` або `/template-shares/cover-source`. Кожен endpoint повертає ZIP профілю `document` зі складу відповідного шаблону. Браузер компілює його і відображає першу сторінку. До архіву обкладинки входять файли документа та ресурси, а доступ перевіряється за правилами відповідного шаблону.

## Склад знімка та приватність

За замовчуванням шаблон і document-export містять лише файли документа, ресурси й entrypoint. `includeContext=true` при створенні шаблону або export profile `project` явно включає текстовий контекст і оригінали матеріалів. Preview показує точний склад; download дозволяє перевірити матеріали перед копіюванням. Коментарі до тексту включаються окремою опцією `includeAnnotations=true`. Копія або ZIP поширеного шаблону містить усі коментарі, включені під час збереження шаблону. Proposals, PDF jobs, історія, credentials, OAuth records і серверні storage keys не копіюються.

TemplateVersion зберігає архів у приватному Blob власника; джерельний project/revision ID у ній не зберігається. Share посилається тільки на TemplateVersion. При копіюванні іншому користувачу bytes публікуються в його tenant storage; SHA може збігатися, але owner/blob IDs і storage keys незалежні. Extraction матеріалів ставиться в нову чергу отримувача, результати оригінального extraction не переносяться.

Перед commit повторно перевіряються ownership і share validity під блокуванням. Відкликання під час staging скасовує весь новий проєкт; повтор того самого ключа не створює ще одну копію. Нові shares мають 256-bit секрет, у БД — тільки SHA-256, строк 1–90 днів (default 7). Відповіді `no-store`; HTTP logger не зберігає URL, headers або token; share URL fragment не надсилається серверу як частина URL.

## Формат ZIP

Службовий manifest лежить у `.typstoria/transfer.json`:

```json
{
  "format": "typstoria",
  "version": 1,
  "profile": "document",
  "entrypoint": "main.typ",
  "files": [
    {
      "path": "main.typ",
      "contentKind": "text",
      "mediaType": "text/plain; charset=utf-8",
      "sha256": "<64 hex chars>"
    }
  ]
}
```

Обидва профілі зберігають explicit порожні папки в optional `directories` manifest; копія шаблону також їх відновлює. Project profile версії 1 додатково має `contextText` і `materials` із name/filename/mediaType/sha256/path. Оригінали матеріалів розташовані у `.typstoria/materials/0`, `/1`, …; ці шляхи не додаються до Typst file tree. Manifest перевіряється strict schema: listed files мусять існувати, hashes збігатися, сторонніх файлів не має бути. Entrypoint override не може суперечити manifest.

Якщо пакет включає коментарі, він використовує версію 2. Маніфест містить посилання та SHA-256 для `.typstoria/annotations.json` і, якщо включено контекст, `.typstoria/context.txt`. Порожній список позначає, що коментарі включили, але їх немає. В іншому разі експорт використовує v1. Імпорт підтримує обидві версії та ZIP із маніфестом під однією кореневою папкою, як в архіві коміту GitHub.

Коментар містить шлях файла, SHA-256 джерела, цитату з сусіднім текстом, UTF-16 діапазон, статус, текст і дату створення. Експорт бере поточні коментарі й визначає їхні шляхи відносно вибраної ревізії. Імпорт створює нові ідентифікатори та записує коментарі від імені власника нового проєкту. Втрачені й неоднозначні прив’язки зберігаються. Коментар до видаленого файла лишається від’єднаним навіть за наявності нового файла з тим самим шляхом.

Без manifest імпортуються звичайні файли дерева. PNG/JPEG/GIF/WebP/PDF/fonts визначаються як ресурси з перевіркою extension/MIME/bytes; інші файли — як валідний UTF-8 текст без NUL. Єдиний текстовий `.typ` може бути entrypoint автоматично; інакше потрібне явне поле. Неправильний синтаксис Typst не блокує імпорт: компіляція виконується окремо.

## Реалізація та ліміти

ZIP обробляється у пам’яті: upload → bounded worker parsing → повна перевірка tree/manifest/resources → публікація immutable blobs → одна DB transaction. Частковий Project не стає видимим; невикористані об’єкти після storage/DB failure належать до майбутнього GC. Окремі transfer jobs/staging tables/черги не вводяться для обмеженого синхронного сценарію. GET export є читанням immutable revision й не потребує idempotency key; import/copy його вимагають.

Парсер працює в worker thread з порожнім environment, 128 MiB JS heap і timeout 20 секунд; одночасно працюють максимум два ZIP parsers (429 `ARCHIVE_BUSY` з безпечним retry); ніколи не розпаковує шляхи на диск і не запускає вміст. ZIP ≤32 MiB, expanded content ≤64 MiB, ≤1100 entries разом із directories, expansion ratio ≤100, один entry ≤10 MiB (до 32 MiB для списку коментарів у межах загального ліміту); зберігаються стандартні квоти тексту/дерева та ≤50 матеріалів. Відхиляються traversal/absolute/Windows/control/reserved paths, дублікати після NFC, file-directory conflicts, symlinks/devices/Unix link extras, encryption, unsupported compression, неправильні CRC/розміри. Nested archives не розпаковуються автоматично.

Експорт використовує stored entries без compression: його ZIP також має вкластися в 32 MiB. Це дає передбачуваний round trip без відхилення власних сильно стиснутих файлів через expansion-ratio policy; надмірний export повертає 413 `ARCHIVE_LIMIT`. Звичайні сторонні ZIP із method 0/8 підтримуються в зазначених межах.

До 100 TemplateVersion /256 MiB логічного archive size на власника, до 30 активних shares на версію. Import/export/template creation мають окремі HTTP rate limits. БД: дві таблиці `template_versions`, `template_shares`; `audit_events.project_id` став nullable для дій над шаблонами, що не залежать від проєкту, а actor FK очищає ці події при видаленні облікового запису.

Міграція: `TemplatesAndTransfer1795375835018`. Rollback відмовляє за наявності template/share records або project-less audit events. Тести: `bundle.spec.ts` — round trip та небезпечні архіви; `templates-transfer.spec.ts` — API, незалежність, tenancy, revocation під час staging, idempotency, failure atomicity, account cleanup та реальна компіляція системних fixtures за `TEST_TYPST_BINARY_PATH`. ZIP writing використовує [yazl](https://github.com/thejoshwolfe/yazl), читання — [yauzl](https://github.com/thejoshwolfe/yauzl).
