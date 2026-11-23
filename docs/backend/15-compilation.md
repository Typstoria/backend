# Компіляція прийнятих ревізій

`POST /api/projects/:projectId/compilations` приймає `{ "revisionId": 1 }` і повертає 202 з job. Потрібен Bearer-токен підтвердженого власника. `Idempotency-Key` не потрібний: кожний успішний запит створює окрему задачу. Request не змінює документ; синтаксично помилковий Typst можна зберегти.

`GET /compilations/:jobId` повертає status, diagnostics, revision ID, fingerprints, timestamps, `isCurrent` та `artifactAvailable`. Поточна семантика `isCurrent` — збіг revision ID із current revision проєкту; hash входів поки є повним snapshot hash, включно з context. Пізнє завершення старої задачі не перезаписує новий PDF.

`GET /compilations/:jobId/pdf` віддає приватний PDF успішного job до expiry. Без результату або після expiry — 409 `ARTIFACT_UNAVAILABLE`. Доступ перевіряється за поточною сесією та власністю проєкту. PDF має `no-store`, attachment disposition та `nosniff`.

## Durable worker

PostgreSQL `compile_jobs` — єдине джерело pending роботи. Redis, BullMQ та outbox не використовуються. Worker раз на секунду після завершення попереднього проходу вибирає до двох due jobs різних owners. Claim, глобальний ліміт двох running jobs, одна running job на owner, attempts і fencing зберігаються в БД, тому дубльована доставка/кілька процесів не опублікують застарілий результат.

```bash
npm run migration:run
npm run worker:compile:dev
# Зі збірки: npm run worker:compile
```

Worker має окремий Nest graph і не потребує Mailjet або HTTP-конфігурації. API може прийняти job без запущеного worker; задача дочекається наступного запуску. Перед проходом відновлюються прострочені running leases. Shutdown припиняє polling, чекає bounded роботи та закриває БД.

Прийнята задача належить проєкту, **logout не скасовує її**. Відкликаний токен більше не читає результат; інша чинна сесія власника може його отримати. Перед початком і publication перевіряється активний owned project. Delete скасовує publication. Requesting session ID у job не зберігається.

## Стани й межі

`queued → running → succeeded|failed|timed_out|cancelled`. Lease — 90 секунд із heartbeat раз на 20 секунд. Тимчасові `RUNNER_UNAVAILABLE`, `STORAGE_UNAVAILABLE`, `INTERNAL_ERROR` мають до трьох спроб із паузами 5/10 секунд. Втрата третьої спроби дає `WORKER_LOST`; Typst errors не повторюються автоматично. Delete дає `ACCESS_REVOKED`.

Admission: до 20 queued/running jobs на owner і 200 глобально. Перевищення — 429. PDF доступний 7 днів; expiry ще не є фізичним GC.

Diagnostics: до 100 повідомлень із безпечним message, file ID/path, severity та UTF-16 point range (start=end). Unknown locations лишають range=null; CLI не надає end span. Українські літери, emoji, CRLF/BOM враховані; див. [доробки](24-quotas-catalog-and-events.md).

## Sandbox компілятора

`SandboxTypstRunner` готує immutable input для спроби, збирає diagnostics, перевіряє PDF і прибирає scratch workspace. Runtime ізольовано за `TypstSandbox` з двома адаптерами: типовий `DockerTypstSandbox` та явний `LinuxTypstSandbox`. Docker runner є стандартним (`TYPST_RUNNER=docker`); Linux вибирається через `TYPST_RUNNER=linux`. Помилка обраного runner повертається як помилка компіляції: перемикання або запуск Typst CLI без sandbox не відбувається.

- 512 MiB RAM, без swap, 1 CPU, 32 tasks, 30 секунд lifetime.
- Read-only input/runtime, окремий output і tmpfs; без host home, секретів та мережі.
- До 25 MiB PDF та 256 KiB stdout/stderr; timeout/abort зупиняє cgroup.
- Новий workspace для кожної спроби; контекст не потрапляє у filesystem компілятора.
- Embedded/project fonts і sealed package/font catalog через TYPST_CATALOG_PATH; runtime downloads відсутні. Catalog SHA входить у compilerFingerprint.
- Немає fallback на незахищений запуск CLI.

Docker runner запускає окремий ephemeral контейнер для кожної спроби через host Docker CLI. Він використовує digest-pinned multiarch Typst 0.14.2 image за замовчуванням:

```text
ghcr.io/typst/typst:0.14.2@sha256:b756590c0713ca5707654f3035e345c1d25dece2051817c11cc5591ae89992d4
```

Змінні worker:

| Змінна                     | Значення за замовчуванням | Призначення                                      |
| -------------------------- | ------------------------- | ------------------------------------------------ |
| `TYPST_RUNNER`             | `docker`                  | `docker` або явна альтернатива `linux`           |
| `TYPST_DOCKER_BINARY_PATH` | `docker`                  | Шлях до Docker CLI на host worker                |
| `TYPST_DOCKER_IMAGE`       | digest-pinned image вище  | Docker image; приймаються лише digest references |
| `TYPST_BINARY_PATH`        | `/usr/local/bin/typst`    | Host Typst executable для `TYPST_RUNNER=linux`   |

Перед першим запуском worker завантаж image вручну. Runtime не підтягує `latest`, не завантажує образ автоматично й не перемикається на інший runner:

```bash
docker pull ghcr.io/typst/typst:0.14.2@sha256:b756590c0713ca5707654f3035e345c1d25dece2051817c11cc5591ae89992d4
npm run worker:compile:dev
```

У контейнері запускається непривілейований UID 1000:1000; root filesystem read-only. Read-only монтуються input поточної спроби та перевірений package/font catalog; runtime береться з pinned image. Host output directory не монтується: PDF до 25 MiB передається через stdout pipe, stderr обмежений 256 KiB. `tmp` — bounded tmpfs; package/font catalog read-only, порожній без `TYPST_CATALOG_PATH`. Контейнер має `--network none`, dropped capabilities, `no-new-privileges`, вбудований seccomp profile, ліміти 512 MiB RAM без swap, 1 CPU та 32 PID. Контейнер має init process та фіксований entrypoint `/bin/busybox timeout -s KILL 30 /bin/typst`. Перед його запуском worker озброює окремий довірений host watchdog із 30-секундним deadline: він переживає SIGKILL окремого worker process та видаляє контейнер, навіть якщо compiler зупинив внутрішній watchdog. Watchdog отримує лише налаштування Docker CLI й назву контейнера, без credentials БД або пошти. Timeout/cancel видаляє весь контейнер; перед компіляцією worker прибирає залишкові compiler containers старше 90 секунд. Спільний оркестратор прибирає scratch після кожної спроби, а покинуті каталоги — після години. Деталі Docker CLI flags — у [офіційній документації Docker](https://docs.docker.com/reference/cli/docker/container/run/), pinned image — у [Typst package registry](https://github.com/typst/typst/pkgs/container/typst).

Docker adapter наразі призначений для host-запуску через npm. У systemd service звичайний `KillMode=control-group` може завершити й detached watchdog разом із worker; тому за наявності `INVOCATION_ID` Docker adapter відмовляє в запуску, а не послаблює ізоляцію. Для такого Linux deployment використовується явний `TYPST_RUNNER=linux`. Docker deployment під systemd потребує watchdog в окремому unit/scope та окремої acceptance-перевірки; його provisioning у цей інкремент не входить.

Linux adapter зберігає Bubblewrap namespaces і transient systemd user cgroup: потрібні host Typst, bwrap, prlimit, user systemd/cgroup v2. Його ліміти — 512 MiB RAM без swap, 1 CPU, 32 tasks, 30 секунд; до 25 MiB PDF та 256 KiB stdout/stderr. Він не є автоматичним fallback.

Обидва adapter обмежують Typst до `/input`, ізолюють мережу та не передають host secrets. Використовуються project/embedded fonts і порожній package catalog; runtime package downloads відсутні. Fingerprint враховує executable/image та runner policy.

```bash
npm run test:integration
npm run test:compiler:docker
TEST_TYPST_DOCKER_IMAGE=ghcr.io/typst/typst:0.14.2@sha256:b756590c0713ca5707654f3035e345c1d25dece2051817c11cc5591ae89992d4 npm run test:integration
```

`test:compiler:docker` запускає compiler tests з реальним Docker sandbox. Integration слід запускати з `DATABASE_URL` окремої тестової БД: перевірки черг обробляють доступні pending jobs, тому робоча БД з користувацькими даними для них непридатна. Integration перевіряє PostgreSQL polling, claim/retry/fencing, ownership, logout/delete та artifact storage. Опційна команда з `TEST_TYPST_DOCKER_IMAGE` додатково проходить API → DB worker → справжній Docker sandbox. Для компіляції потрібен робочий Docker daemon і завантажений pinned image.

## Обкладинки проєктів

Після успішної компіляції прийнятої ревізії той самий compile worker обробляє окрему durable чергу `compile_jobs.preview_*`. Обкладинка — PNG першої сторінки, експортований із того самого immutable snapshot через Typst (`--format png --pages 1 --ppi 72`) у чинному Docker/Linux sandbox. Окремого PDF renderer чи host-конвертера немає. Ліміти: 2 MiB, до 4096 px на сторону та 8 млн пікселів; sandbox зберігає чинні CPU/memory/time/network limits. Компіляції пропозицій обкладинок не створюють.

Успішний PDF публікується до початку цієї стадії. Помилка PNG не змінює PDF status; є три спроби з durable lease/fencing та recovery. PDF і PNG поділяють ліміт двох одночасних задач глобально й однієї на власника. Перезапускати слід API та compile worker після міграції `AddProjectPreviews`; її backfill ставить у чергу лише найновішу успішну прийняту компіляцію кожного активного проєкту.

`ProjectDto.preview` містить `{revisionId, version}` або `null`. Версія — SHA-256 зображення. `GET /api/projects/:projectId/preview?version=…` повертає приватний `image/png` з `no-store`; потрібні власність, grant проєкту та `documents:read` для MCP. Інша версія або відсутня обкладинка дають 404. Storage key/Blob ID назовні не передаються. Файл не входить до snapshot, дерева, revision history чи compiler input; publication не змінює дату редагування проєкту.

Вказівник обкладинки оновлюється атомарно за порядком revision ID, потім compile job ID. Пізня стара робота не замінює новішу. Нове редагування, невдала компіляція й семиденний expiry PDF залишають останню успішну обкладинку. Вона доступна до заміни або видалення проєкту незалежно від PDF TTL. Soft delete одразу блокує читання й publication. Фізичний GC непотрібних blobs лишається спільним обмеженням поточного сховища; ця зміна не додає видалення immutable об’єктів, які можуть мати інші посилання.

## Відкриття PDF разом із робочим простором

`GET /api/projects/:projectId/compilations/latest-pdf` — read-only пошук останнього доступного PDF прийнятого документа. Відповідь `{job, revisionNumber}`; підтверджена відсутність — `{job: null, revisionNumber: null}`. Обирається успішний job із наявним artifact reference і непростроченим PDF, за номером ревізії, потім job ID у спадному порядку. Proposal previews виключаються. Нове редагування чи невдала новіша компіляція не прибирають старий доступний результат.

Після підтвердженої відсутності frontend викликає `POST /api/projects/:projectId/compilations/ensure` без body. Під тим самим global admission lock та блокуванням проєкту сервер повторно перевіряє доступний PDF, потім активний accepted job поточної серверної ревізії. Якщо такого результату чи задачі немає, створює одну задачу поточної збереженої ревізії. Відповідь 200 — `{job, revisionNumber}`. Дві вкладки можуть підхопити той самий queued/running job; успішне завершення між GET та POST також не потребує зайвої компіляції. Terminal failure не повторюється frontend автоматично; нове відкриття чи явний повтор можуть запустити нову спробу. Звичайний `POST /compilations` зберігає семантику окремої ручної компіляції.

Обидва endpoint перевіряють власність/grant проєкту, `compile:read` і `documents:read`; ensure додатково потребує `compile:run`. Відповіді мають `no-store`. Недоступність API/storage не є відповіддю про відсутність PDF. Семиденний TTL не змінено: за підтвердженої відсутності доступного артефакту запускається нова компіляція.
