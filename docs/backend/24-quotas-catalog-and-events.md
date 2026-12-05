# Завершення backend: квоти, каталог, події та діагностика

Ці доробки реалізовані без зовнішніх облікових записів. Нові таблиці й окремі черги не додані. Подальша перевірка реального GitHub App, незалежних MCP clients і публічного сервера залишається потрібною.

## Квоти власника

`GET /api/storage/usage` з web Bearer token повертає використання й ліміти для всіх проєктів користувача:

| Ресурс                                             | Початковий ліміт |
| -------------------------------------------------- | ---------------- |
| Unique Blob bytes + текст контексту всіх snapshots | 1 GiB            |
| Blob records                                       | 100 000          |
| Snapshots, включно з candidates/editor previews    | 10 000           |
| Accepted revisions, включно з restore              | 10 000           |
| Compile jobs, включно з terminal metadata          | 20 000           |

Це спільні ліміти акаунта поверх чинних upload/material/template/queue quotas. Duplicate file bytes одного власника рахуються один раз, текст контексту — для кожного збереженого snapshot. Tombstoned projects та expired artifacts рахуються до фізичного cleanup. Ліміти визначені в `OWNER_LIMITS`, без тарифних планів чи лічильників, які потрібно синхронізувати з даними.

Перед staging є перевірка, а перед публікацією метаданих у транзакції — повторна перевірка під одним owner advisory lock. Це працює для save/proposals/import/template copy/materials/uploads/editor preview і PDF. Два конкурентні запити не обходять ліміт. Restore перевіряє accepted revision count окремо: повторне використання snapshot не дає необмежено створювати нові ревізії.

Перевищення дає `429 OWNER_STORAGE_QUOTA`, `OWNER_HISTORY_QUOTA` або `COMPILE_HISTORY_QUOTA`; прийняті дані не видаляються. Якщо квота заповнилася під час компіляції, job стає `failed` із `STORAGE_QUOTA_EXCEEDED`, без беззмістовних автоматичних повторів. Maintenance прибирає terminal compile metadata старше 30 днів лише без живого artifact і без ProposalValidation reference. Accepted history живих проєктів зберігається.

Квота вимірює збережені доменні дані. Тимчасові bytes перед невдалою транзакцією, PostgreSQL indexes/WAL та системні logs не входять до неї; для них залишаються GC, вільне місце й моніторинг диска на сервері.

## Каталог Typst packages/fonts

Адміністратор готує новий каталог поза uploaded projects:

```text
catalog-v1/
  packages/preview/example/0.1.0/typst.toml
  packages/preview/example/0.1.0/lib.typ
  fonts/Example.ttf
```

```bash
npm run build
npm run catalog:seal -- /absolute/path/catalog-v1
```

Команда створює `manifest.json` із SHA-256, розміром кожного файла і hash каталогу. Наявний manifest не перезаписується; для оновлення використовуйте новий каталог. Задайте `TYPST_CATALOG_PATH=/absolute/path/catalog-v1` однаково для API та compile worker і перезапустіть процеси. Пакети й шрифти додаються серверним адміністратором; мережевого завантаження всередині компілятора немає.

Перед кожною native execution assets перевіряються й копіюються в приватний workspace; `/packages` та `/fonts` монтуються read-only. Tinymist використовує той самий каталог. System backup також зберігає перевірений `catalog/` та catalogSha256; при restore задайте TYPST_CATALOG_PATH на відновлений каталог й збережіть відповідні pinned native binaries. Catalog hash входить у compilerFingerprint разом із політикою ізоляції та bytes binary. Зміна файла після seal відхиляється. Ліміти каталогу — 5000 файлів, 128 MiB загалом, 16 MiB на файл, 2 MiB manifest; symlinks/traversal не дозволені. Package paths містять namespace/name/version; fonts — TTF/OTF/WOFF/WOFF2 assets, фактична підтримка визначається встановленим Typst.

Без TYPST_CATALOG_PATH пакети порожні; embedded/project fonts працюють. `GET /api/compiler/catalog` показує оголошені packages/fonts і catalog SHA без host paths або bytes. MCP має readonly `get_compiler_catalog` із `compile:read`. Це metadata manifest, а не окремий health check усіх assets; фактичні bytes перевіряються при materialization. Зовнішні пакети/шрифти конкретного deployment обираються окремо від реалізації цього механізму.

## Повідомлення про оновлення

`GET /api/projects/{projectId}/events` — web-only SSE. Для Bearer header використовуйте streaming fetch; токен у URL не підтримується. Приклад повідомлення:

```text
id: <server-epoch>:42
event: project.changed
data: {"projectId":1,"revisionId":12,"reset":true}
```

Це сигнал перечитати REST state/status, а не повний документ чи нове джерело істини. Дані не містять тексту, token або storage key. Poll раз на 2 секунди відстежує revisions/metadata/audit і worker-only compile/history/material/backup transitions. Count + latest ID помічають також commit меншого audit ID, який завершився пізніше за більший ID.

Для reconnect передайте `Last-Event-ID`. У пам’яті зберігаються 32 останні frames проєкту; невідомий/застарілий cursor, restart або інший API instance дає `reset: true` і потребує refetch. Replay cache обмежений 64 проєктами та 5 хвилинами без використання. Durable event log чи outbox не додаються.

До 2 streams на власника, 32 на API instance; lifetime — 1 година, heartbeat — приблизно 15 секунд. Повільний читач із переповненим output buffer від’єднується. Відкликання/expiry token, authVersion, email verification і доступ до проєкту перевіряються під час polling; втрата доступу закриває stream. У reverse proxy потрібні вимкнене buffering та підтримка довгого HTTP response, як у `deploy/nginx.conf.example`.

## CLI-помилки та UTF-16

Compile diagnostics повертають `range.start`/`range.end` у нульових UTF-16 координатах. Typst 0.14.2 short diagnostics містять лише початкову позицію: `start === end` позначає точку, повний end span не вигадується. Unknown file/invalid coordinate/non-UTF-8 source лишають `range: null`. У CLI Typst 0.14.2 номери рядків починаються з 1, Unicode-scalar стовпці — з 0; adapter не віднімає одиницю від стовпця перед перетворенням у UTF-16. Adapter враховує Unicode scalar columns, українські літери, emoji, CRLF та UTF-8 BOM. Tinymist діагностика редактора й далі використовує його власні ranges/document versions.

## БД та довгі каскади

Міграція `1795408930820-StorageReferenceIndexes` додає 21 звичайний index для reference lookups/GC/cascades; дані та FK не змінюються. Source/candidate/material/archive/PDF references перевіряються без нових counter tables. Індекси присутні й у TypeORM metadata. Після інтеграції обкладинок `1795460000000-ProjectPreviewReferenceIndexes` додає індекси `projects.preview_blob_id` та `preview_revision_id`; GC зберігає поточну обкладинку після очищення PDF jobs і не видаляє queued/running preview work.

Звичайний SQL має server timeout трохи коротший за client query timeout: запит скасовується на сервері до завершення клієнтського очікування. Підтверджене видалення акаунта й offline maintenance використовують bounded bulk queries: server deadline 55 секунд, client 60 секунд. Deferred FK перевіряються явно перед COMMIT. Це дозволяє прибрати велику історію атомарно, не залишаючи непомічений DELETE після короткого client timeout.

## Перевірки

Unit/native/PostgreSQL tests покривають dedup/concurrent quota admission, усі blob writers, restore без нового snapshot, окремий snapshot count, compile history, PDF quota failure, видалення акаунта з 10 000 revisions, SSE ownership/quota/replay/revocation/late commits, sealed catalog tamper/symlink rejection, реальні Typst package/font imports, Tinymist package completion та Unicode/BOM diagnostic points.

`npm run release:check -- --soak-seconds=60` додає хвилинний сценарій: 10 користувачів, 10 SSE streams, read/save з паузою 500 мс і повторні пари реальних 20-сторінкових компіляцій. Client IPs моделюються через довірений loopback proxy, rate limits не вимикаються. Як і короткий drill, він працює на власних тимчасових БД, створює system backup і перевіряє restore; GitHub/Mailjet не викликаються. JSON report містить requests, p95, native durations, events та failures. Результат не є заміною production soak на цільовому сервері.

Підтверджений локальний результат 23.11.2026: **142 unit + 182 integration + 10 native tests**. Хвилинний soak: **698 requests, 10 streams, 288 events, 102 native compilations, 0 errors, p95 CRUD 496 мс**; native durations 966–1375 мс. Backup/restore відновив package catalog після видалення його оригіналу й відтворив той самий PDF SHA. Index migration round trip та zero schema drift перевірені на тестовій БД; локальний API/workers перезапущені з новою версією.
