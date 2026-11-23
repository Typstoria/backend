# P9: експлуатація та готовність backend

Реалізовано offline maintenance/GC, узгоджену серверну резервну копію, повторюваний restore/load drill і шаблони запуску. Публічний production deployment, реальний GitHub App та матриця незалежних MCP-клієнтів ще не перевірені. P9 і вся поставка не позначені завершеними.

## Очищення

Після `npm run build` зупиніть API, compile/history/extract/backup workers і сторонні CLI, що працюють із цією БД. `npm run maintenance` показує dry-run JSON; `npm run maintenance -- --apply` виконує один прохід. Для dev є `npm run maintenance:dev`. Команда відмовляється працювати, поки є runtime або інші database clients. Новий API/worker також не стартує під час maintenance/backup.

Використовується один advisory lock на БД: runtime тримає shared lease протягом усього життя, maintenance/backup — exclusive lease включно з роботою з файлами. При втраті runtime lease процес припиняє доступ до БД й завершується; supervisor може його перезапустити. Для standalone TypeORM/migration/admin tools залишається правило не запускати їх у цей час. Старі версії API без runtime lease виявляються через `pg_stat_activity`.

Поточні правила:

| Дані                                                             | Поведінка                                                                                               |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Accepted revisions живого проєкту                                | Зберігаються всі, незалежно від віку                                                                    |
| PDF                                                              | Після artifact expiry прибирається blob reference; metadata job зберігається                            |
| Editor preview                                                   | Після editor expiry job видаляється, неприв’язаний snapshot стає кандидатом GC                          |
| Staged upload                                                    | Прибирається прострочене staging reference; файл історичної ревізії залишається                         |
| Proposal                                                         | Accepted зберігається; rejected/expired draft видаляється через RETENTION_PROPOSAL_DAYS після expiresAt |
| Видалений проєкт                                                 | Фізично видаляється після RETENTION_DELETED_PROJECT_DAYS; незалежні templates зберігаються              |
| Audit                                                            | Прибирається після RETENTION_AUDIT_DAYS                                                                 |
| OAuth records / shares                                           | Прострочені records та прострочені/відкликані shares прибираються                                       |
| Snapshots/material versions/blobs                                | Лише без посилань; мінімальний вік 24 години                                                            |
| Осиротілі байти, staging temp, editor/compile scratch, Git repos | Лише відомі імена, без symlink traversal, старші доби; Git repo — лише без відповідного проєкту         |

Defaults: deleted projects — 30 днів; proposals — 30 днів після expiry; audit — 90 днів. Вони задаються через `.env.example`; команда сама не планується й без `--apply` нічого не видаляє. Після введення реального production retention ці значення слід узгодити з власником продукту.

Перевіряються всі blob references: accepted/candidate snapshot files, material versions, staged uploads, compile artifacts та незалежні template archives. MaterialVersion, яка є stable materialId, також зберігається, поки на неї посилається snapshot. SQL cleanup проходить одну транзакцію з перевіркою deferred FK. Фізичні файли видаляються після commit: збій файлового storage залишає зайві байти для наступного проходу. Ліміти проходу — до 1000 рядків більшості категорій, 100 проєктів, 1000 файлів і 100 каталогів. За потреби команду повторюють.

## Серверна резервна копія

Після зупинки runtime:

```bash
# Local PostgreSQL у Compose:
npm run backup:system -- .local/backups/system-20261123 --docker

# Host pg_dump з поточною DATABASE_URL:
npm run backup:system -- /srv/typstoria-backups/system-20261123
```

Потрібний **новий** destination поза runtime storage. Команда утримує той самий exclusive lease, запускає custom-format pg_dump і копіює кожний Blob із перевіркою tenant key, розміру та SHA-256. Успішна копія має `database.dump`, `blobs/`, опційний sealed `catalog/`, `manifest.json` з dump SHA, кількістю/обсягом blobs і списком міграцій. Копія публікується перейменуванням готового каталогу. Без manifest копія не завершена; залишки `.partial-*` після аварійного завершення прибираються оператором.

Git repos відтворюються зі snapshots, editor buffers не є прийнятими даними. Pinned native binaries, environment, GitHub PEM/encryption key і MCP cookie key зберігаються окремо в захищеному сховищі конфігурації. Database dump містить приватні дані всіх tenants: backup directories мають mode 700, файли — 600. Копію потрібно винести з того самого диска/host та забезпечити її шифрування і retention на обраному backup storage. Такий storage ще не обрано.

Restore завжди спершу перевіряється на новій порожній БД. Для локального прикладу:

```bash
docker compose exec -T db createdb -U typstoria typstoria_restored
docker compose exec -T db pg_restore --exit-on-error --no-owner -U typstoria -d typstoria_restored < .local/backups/system-20261123/database.dump
```

Перевірте dump SHA з manifest, скопіюйте `blobs/` у новий приватний storage, задайте нову `DATABASE_URL`, `BLOB_STORAGE_PATH` і окремий `GIT_STORAGE_PATH`. Відновіть environment/ключі. Запустіть API/workers; для кожного projectId виконайте `npm run history:rebuild -- <projectId>`. Перевірте login, historical state/download, PDF, proposals, materials, templates і нову компіляцію. Working DB не замінюється до такого прогону.

## Повторюваний release drill

```bash
npm run build
npm run release:check
# Якщо pg_dump/pg_restore встановлені на host:
npm run release:check -- --host-tools
```

Базова DATABASE_URL використовується для підключення до PostgreSQL instance; роль повинна вміти CREATE DATABASE. Скрипт створює дві власні `typstoria_drill_*` БД, засіває контрольовані облікові записи без Mailjet/GitHub запитів, створює source/resource/context/material/proposal/annotation/template, компілює реальним sandboxed Typst і пише Git. Потім запускає **backup:system**, відновлює копію в другу БД і перевіряє password login, history, bytes/hashes, збережений PDF, extraction, proposal, annotation, template, той самий Git SHA після rebuild та нову компіляцію. Власні БД видаляються після завершення, також при помилці; робоча БД не використовується для fixtures і не перезаписується.

Паралельно перевіряються 10 окремих користувачів: 60 GET state/POST changes запитів при двох реальних компіляціях 20-сторінкових fixtures. Report відокремлює restorePassed і loadTargetsPassed; невиконаний p95 робить підсумковий exit code ненульовим, проте не заважає перевірити restore. Це короткий regression/load smoke, не тривалий soak і не вимірювання місткості production.

Початкові локальні виміри 23.11.2026: Node 24.22.0, 4 logical CPUs (Xeon E5462), RAM 7932 MiB; 10 users/60 requests, 2 running compiles спостерігалися. Початковий p95 CRUD був 513–539 мс за цілі <500 мс. Незалежні metadata reads у state/save переведено з послідовного очікування на Promise.all поза write transaction. Останній прогін: **p95 CRUD 308 мс**, queue acceptance 20–25 мс, дві компіляції — 1893/1958 мс; **короткий локальний load target виконано**. Restore через нову команду system backup пройшов: 29 Blob перевірено, 2 Git commits відбудовано з тими самими SHA. Фактичний JSON останнього прогону й приватні logs зберігаються у `.local/p9-drill-*/`.

## Шаблони deployment

`deploy/systemd/typstoria@.service` — **user unit** для виділеного непривілейованого облікового запису; `deploy/run-service.sh` запускає лише api/compile/history/extract/backup. Шлях у шаблоні — `/srv/typstoria/backend`, secrets environment — `/srv/typstoria/secrets.env`. Потрібні Node 24, PostgreSQL 16, Git, Typst, Tinymist, Bubblewrap, prlimit, pdftotext і працездатні systemd user cgroups. Для роботи після logout потрібен налаштований user manager/linger. Перед запуском перевірте sandbox suite на цільовому host; шаблони тут не є доказом production provisioning.

Для production задайте NODE_ENV=production, HOST=127.0.0.1, точні HTTPS PUBLIC_WEB_URL/CORS_ORIGINS/MCP_PUBLIC_ORIGIN, MCP_OAUTH_COOKIE_KEY і MAILJET settings, абсолютні persistent storage/binary paths. `TRUST_PROXY=loopback` вмикається лише для reverse proxy на цьому host. Довільний `true` не підтримується; за замовчуванням forwarded IP не довіряється.

Шаблон systemd задає `TYPST_RUNNER=linux`: його cgroups сумісні з host Bubblewrap runner. Docker adapter потребує окремого watchdog поза service cgroup і відмовляє під `INVOCATION_ID`; цей unit не є Docker deployment template.

`deploy/nginx.conf.example` показує HTTPS redirect, TLS, HTTP/1.1 WS upgrade, buffering off і upload/time limits для окремого API hostname. Замініть `.invalid` hostname й certificate paths, перевірте nginx config на сервері. Swagger production за замовчуванням вимкнений. PostgreSQL і storage не публікуються.

Після встановлення user unit:

```bash
systemctl --user daemon-reload
systemctl --user enable --now typstoria@api typstoria@compile typstoria@history typstoria@extract typstoria@backup
systemctl --user status typstoria@api
journalctl --user -u typstoria@api
```

Для backup/maintenance зупиніть усі п’ять units, дочекайтеся drain, виконайте команду, потім запустіть units. Початковий P9 не потребував schema migration; завершальна міграція StorageReferenceIndexes додає indexes для GC/cascades без зміни даних. Оновлення binaries проводиться після перевірок і резервної копії; автоматичного remote deployment тут немає.

## MCP client matrix

| Client                               | Evidence                                                                                        | Status                |
| ------------------------------------ | ----------------------------------------------------------------------------------------------- | --------------------- |
| Official TypeScript SDK client 2.4.0 | PostgreSQL/MCP integration: tools, resources, scopes, OAuth/PKCE, refresh/revoke, proposals/PDF | Automated local tests |
| Independent real client №1           | User-selected app/version, read → proposal → PDF, OAuth/PAT, revoke/reconnect                   | Pending               |
| Independent real client №2           | Another app/version, same scenarios                                                             | Pending               |

## Що ще потрібно закрити

1. Цільовий сервер, API/frontend domains і TLS; deployment/sandbox smoke на ньому, поштові та OAuth URL, persistent storage й off-host backup policy.
2. Два незалежні MCP clients: назви/версії, OAuth/PAT read→proposal→PDF, revoke/reconnect. SDK integration tests уже є; live client matrix не замінена тестовим SDK.
3. Реальний GitHub App/тестовий repo — відкладено за рішенням користувача; installation, public/private scope, webhook/revocation і remote conflict перевіряються вже з обліковим записом.
4. Frontend інтеграція editor/review/consent/templates/materials/share і GitHub callback. Готовність frontend не включається у відсоток backend-коду, але потрібна для наскрізної демонстрації.
5. Завершальні backend доробки реалізовано: [квоти, sealed каталог, SSE та UTF-16 CLI positions](24-quotas-catalog-and-events.md). CLI повідомляє точку start=end, а не невідомий end span. Production load/soak залишається acceptance кроком на цільовому сервері.

Mailjet і Google settings у локальному environment уже задані; повторно надсилати їх не потрібно. Локальний MCP OAuth увімкнено на `http://127.0.0.1:3000/mcp`; cookie key створено локально й збережено лише у приватному `.env`, discovery endpoints перевірені через HTTP. Для нових ключів використовуються environment/secret files, не чат. API key OpenAI/іншої LLM backend не потребує: зовнішній MCP client сам працює з моделлю.

Орієнтовна оцінка всього backend — **близько 95%**: функціональний код P1–P8 та локальні P9 доробки реалізовані; зовнішній acceptance і production provisioning ще залишилися. Це оцінка обсягу, а не відсоток тестів чи production SLA. Після реального server/client/GitHub acceptance оцінка переглядається.

Фінальний локальний прогін завершальних доробок: 142 unit tests, 182 PostgreSQL integration tests, 10 native sandbox tests; minute soak — 698 REST requests, 10 SSE streams, 288 events, 102 native compilations, 0 errors, CRUD p95 496 мс. Restore з незалежно відновленим package catalog повернув той самий PDF SHA. Міграція індексів застосована локально після system backup; schema drift 0. Детальний контракт — [24-quotas-catalog-and-events.md](24-quotas-catalog-and-events.md).
