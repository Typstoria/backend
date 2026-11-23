# Безпека, розгортання та експлуатація

Статус: запропонована технічна політика v0.1. Публічне серверне розгортання погоджено; конкретний хостинг, бюджет і навантаження ще не задані.

## 1. Межі довіри

Недовірені: HTTP/MCP запити, Typst-текст, архіви, PDF/SVG/XLSX, context materials, URL OAuth client metadata, remote Git state та відповіді зовнішнього ШІ.

Довірені компоненти мають різні можливості: API керує доменним станом, workers виконують визначені задачі, runner компілює лише переданий snapshot. Ні текст документа, ні MCP tool call не можуть задавати executable, довільний CLI flag, server path чи команду Git.

Інструкції всередині контекстних матеріалів — дані для клієнта, не серверні правила. Сервер перевіряє scopes і proposal policy незалежно від поведінки LLM.

## 2. Облікові записи та credentials

- Паролі хешуються Argon2id через підтримувану бібліотеку; параметри підбираються вимірюванням на сервері. Готовий hash не повертається через DTO.
- Реєстрація, login, resend і forgot password мають rate limit та загальні відповіді, які не розкривають існування email.
- Verify/reset challenge випадковий, одноразовий, з hash у БД і expiry. Використання позначається атомарно. Reset не входить у систему автоматично.
- Запропонована політика: до email verification доступні підтвердження адреси, повторне надсилання, власний профіль, керування власними сесіями та вихід; проєкти та OAuth consent доступні після verification.
- Веб використовує один непрозорий Bearer access token через Authorization header, без auth cookies, CSRF-токена та refresh-токена. Logout відкликає поточний токен; reset password відкликає всі web sessions. Зміна або скидання пароля інвалідує OAuth-підключення та їхні refresh tokens.
- OAuth provider використовує production adapter у PostgreSQL, ротацію signing keys, перевірку audience, redirect URI, PKCE та refresh reuse. In-memory demo provider не підходить.
- GitHub App private key, Mailjet API keys, signing keys і storage credentials — тільки secrets environment/secret store. GitHub access token отримує worker; його немає в проєктному Git config або backup archive.
- Відкликання перевіряється на кожній новій операції. Для вже запущеної задачі також перевіряється актуальний дозвіл перед публікацією; приватний артефакт завжди читається з повторною authorization.

## 3. Ізоляція компіляції

Runner виконує **одну компіляцію в окремому sandbox/container**, не від імені процесу API. Довірений compile worker працює на host і створює ephemeral Docker container через Docker CLI за замовчуванням; Linux adapter із Bubblewrap/systemd можна вибрати явно. Docker доступ потрібен лише worker process. Docker socket не монтується в API або compiler container. Контейнер має init та BusyBox timeout; додатковий довірений host watchdog переживає SIGKILL окремого worker process і видаляє контейнер за deadline. Docker adapter відмовляє в запуску всередині systemd service до налаштування незалежного watchdog unit/scope; для такого Linux deployment залишається `TYPST_RUNNER=linux`.

У sandbox:

- непривілейований UID, read-only root filesystem;
- тільки input цього job як read-only mount; PDF передається bounded pipe, scratch `tmp` обмежений;
- вимкнена мережа, немає PostgreSQL/Redis/storage credentials;
- CPU/memory/PID/output/time limits, `no-new-privileges`, dropped capabilities, seccomp;
- мінімальний allowlisted environment, фіксовані binary, fonts/packages;
- запуск без shell і без виконання довільних precompile scripts;
- примусове завершення та видалення всього контейнера при timeout/cancel; перед компіляцією worker прибирає власні залишкові compiler containers старші 90 секунд, scratch space старше години.

Вхід Typst обмежується `--root` для job workspace. Typst сам обмежує файлові шляхи [project root](https://typst.app/docs/reference/foundations/path/), але це не замінює ОС-ізоляцію і ресурсні ліміти.

Package catalog усередині sandbox порожній і read-only, а мережа вимкнена; package downloads під час компіляції неможливі. Embedded і project fonts доступні. Якщо потрібного пакета немає, compile повертає діагностику, а не запускає непередбачуваний fetch.

LSP/Tinymist і парсери context materials також обробляють недовірений вміст, тому мають ізольовані процеси/сесії, квоти й timeout. Вебдовірені credentials не передаються в їхній environment. Preview не отримує менш суворих прав, ніж authoritative compile.

## 4. Файли, архіви та приватний storage

- Paths — відносні POSIX, нормалізовані один раз. Заборонені absolute paths, `..`, NUL/control chars, Windows drive/UNC, `.git`, `.typstoria`, дублікати після нормалізації.
- Не можна імпортувати symlinks/hardlinks/devices, виконувані hooks чи вкладені архіви для автоматичного розпакування.
- До extraction перевіряються кількість entries, declared/uncompressed size; під час streaming extraction контролюються фактичні байти. Суперечливі назви або ZIP bomb → відхилення всього імпорту.
- Extension, MIME та фактичний формат перевіряються узгоджено. SVG не вставляється у вебсторінку як довірений HTML; preview лише через ізольований render або безпечну віддачу.
- Storage bucket приватний, без directory listing. Завантаження йде через authorized API; сирий storageKey не є публічним URL.
- Відкриття share link дає доступ лише до конкретного TemplateVersion. Token не записується в application logs; використовується Referrer-Policy. Непридатні/відкликані links не розкривають оригінальний projectId.
- Git CLI запускається з відключеними hooks, обмеженим environment і власним config; path/branch/remote не можуть бути CLI option injection.
- GitHub remote обирається через відому GitHub API integration і repository ID. Довільні Git/HTTP URLs на внутрішні адреси не приймаються.

## 5. Початкові ліміти для перевірки

Це стартові конфігурації для тестування, а не виміряні можливості сервера.

| Ресурс                         | Початковий ліміт                                             |
| ------------------------------ | ------------------------------------------------------------ |
| Text file / context text       | 1 MiB кожен                                                  |
| Binary file / context material | 10 MiB                                                       |
| Поточний snapshot              | 64 MiB, до 500 файлів/матеріалів сумарно                     |
| ZIP upload                     | 32 MiB compressed, 64 MiB extracted, max expansion ratio 100 |
| Compiled PDF                   | 25 MiB                                                       |
| Compiler logs                  | 256 KiB, без secrets і host paths                            |
| Compile                        | 30 секунд, 512 MiB RAM, 1 CPU на sandbox                     |
| Compile concurrency            | Початково 2 глобально та 1 running на користувача            |
| MCP text chunk                 | 32 KiB, bounded search matches                               |
| MCP embedded PDF               | До 5 MiB; більші файли через authorized download             |
| Proposal batch                 | До 200 операцій у межах project quotas                       |
| LSP                            | До 2 sessions на користувача, idle timeout 10 хвилин         |

Реалізований ресурсний staging має TTL 24 години та квоти unexpired references: 400/256 MiB на owner, включно з прикріпленими. Формати, перевірки й поведінка expiry описані у [14-resource-uploads.md](14-resource-uploads.md). Поточний snapshot обмежений 500 файлами та 64 MiB включно з текстовим контекстом; Контекстні матеріали мають окремі квоти та ізольований extraction worker: див. [20-context-and-annotations.md](20-context-and-annotations.md).

До публічного запуску додаються квоти загальної історії/кандидатів/артефактів на користувача, queued jobs і запитів за інтервал. Обсяг поточного snapshot сам по собі не стримує необмежений ріст історії.

## 6. Запуск

Для development Docker Compose запускає лише PostgreSQL. API та workers запускаються на host; їх не додають як довгоживучі Compose services. За типової конфігурації compile worker створює окремі ephemeral compiler containers через host Docker CLI; це не змінює склад Compose. Для явного `TYPST_RUNNER=linux` потрібні Bubblewrap, prlimit і user systemd/cgroup v2. API не потребує Redis чи storage для старту; Mailjet API credentials та підтверджений відправник потрібні в усіх середовищах. Runner setup і межі — у [15-compilation.md](15-compilation.md).

Для першого production deployment достатньо одного host із розділеними процесами й persistent volumes; масштабування до кількох host не є передумовою першої поставки. Підбір CPU/RAM робиться за load test, включно з Tinymist і extraction.

Послідовність deployment:

1. Перевірити конфігурацію й доступність backups.
2. Зібрати образи з pinned dependencies/digests; перевірити runner fingerprint.
3. Застосувати сумісні міграції окремою задачею.
4. Оновити API/workers, перевірити readiness та smoke scenarios.
5. Перевірити TLS, email links, OAuth issuer/resource URLs, MCP routing і SSE/WS proxy settings.

Публічно доступні тільки reverse proxy ports. PostgreSQL, storage admin та runner не експонуються. Secrets не зберігаються у Git. `.env.example` містить лише назви та безпечні приклади.

## 7. Черги та відновлення

Pending job/mapping записується атомарно з доменною зміною. Worker читає due records із PostgreSQL, без Redis/outbox. Claim/leases/fencing забезпечують recovery і захист від застарілих спроб; retries обмежені. Compile/history мають окремі процеси. Ready repos не перевіряються постійно; після втрати storage запускається `history:rebuild`.

## 8. Спостережуваність

Структуровані logs: requestId/jobId/projectId, actor ID, код дії, duration, outcome. Не логуються passwords, tokens, email challenge links, повний Typst/context або вміст PDF.

Метрики: API error/latency, queue age, compile duration/error/timeout, worker heartbeat, storage growth, Git lag, backup age/failure, LSP session count, extraction failures. Health liveness показує життя процесу; readiness — готовність приймати відповідні операції. Збій runner не повинен забороняти читання збережених документів.

## 9. Резервні копії та перевірка відновлення

GitHub backup користувача не є backup всієї системи: там немає users/sessions, grants, proposals, анотацій і всієї службової БД. Відновлення сервісу потребує PostgreSQL dump/PITR policy, storage objects, конфігурації й захищеної копії ключів. Внутрішні Git repos можна відновити зі snapshot/mapping, але зберігати їхню копію доцільно для швидкості.

Запропоновані цілі для початкового deployment: backup щодня, RPO до 24 годин, RTO до 2 годин, 7 щоденних і 4 щотижневі копії. Вони набувають статусу перевірених тільки після restore drill.

Узгоджена копія: зафіксувати DB snapshot/backup boundary, зберегти всі blobs, на які він посилається, призупинити GC до завершення backup; metadata inventory і checksums зберігати разом. Blobs immutable, тому пізніші нові blobs не шкодять такій копії. Автоматичне очищення не повинно видаляти об'єкти активного backup.

Restore drill на чистому середовищі перевіряє login, приватний проєкт, кілька історичних ревізій, candidate proposal, context materials, компіляцію і Git reconciliation. Тільки наявність архіву без такого тесту не є виконанням вимоги відновлення.

P9 implementation: [offline maintenance, узгоджений system backup, restore/load evidence та deployment templates](23-release-and-operations.md). Для локального reverse proxy додано `TRUST_PROXY=loopback`; default false не довіряє forwarded IP. Ціль production load і live external acceptance залишаються відкритими.
