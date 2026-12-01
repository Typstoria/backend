# P8: редактор і GitHub backup

Реалізовано backend: тимчасові Tinymist workspaces, REST/WS proxy, outline, preview незбереженого тексту та одностороннє копіювання прийнятих ревізій у GitHub. Реальний GitHub App/репозиторій поки не підключено за рішенням власника проєкту. Frontend використовує редакторські команди через REST. Frontend GitHub має налаштування копії та обробник повернення після підключення.

## Редактор: короткий сценарій у Swagger

Потрібні підтверджений користувач, web Bearer token, проєкт і доступне середовище Tinymist. API запускає Tinymist на вимогу. Перед показом команд web-клієнт читає `GET /api/editor/availability`.

1. `POST /api/projects/{projectId}/editor-sessions` з `{}` або `{ "revisionId": 11 }`. У відповіді збережіть `id`, `mainFileId`, `files[].documentVersion`. Це копія конкретної прийнятої ревізії; початкова версія кожного текстового буфера — `1`.
2. `PATCH /api/editor-sessions/{id}/files/{mainFileId}` з `{ "expectedDocumentVersion": 1, "content": "= Новий заголовок\nТекст чернетки" }`. У відповіді буде `documentVersion: 2`. Повтор зі старою версією дає `409`.
3. `POST /api/editor-sessions/{id}/query` з `{ "fileId": 5, "documentVersion": 2, "method": "outline" }`, підставивши свій fileId. Так само доступні `diagnostics`, `formatting`, `completion`, `hover`, `definition`. Для останніх трьох додайте `position: { "line": 0, "character": 3 }`; координати починаються з нуля, character рахується в UTF-16. Formatting повертає edits, які клієнт застосовує окремо.
4. `POST /api/editor-sessions/{id}/previews` без body → `202` з job `id`. Compile worker має працювати. Опитуйте `GET /api/editor-sessions/{id}/previews/{jobId}` до `succeeded`, потім скачайте `/pdf`. `isCurrentDraft: false` означає, що після постановки preview текст уже змінився.
5. Щоб зберегти результат, виконайте звичайний `POST /api/projects/{projectId}/changes` із `baseRevisionId` і `updateText`. PATCH буфера і preview **не створюють прийнятої ревізії**. Після save/зміни дерева відкрийте workspace на новій ревізії.
6. `DELETE /api/editor-sessions/{id}` завершує процес, видаляє workspace і закриває доступ до його preview.

Сесія прив’язана до конкретного web token. Інший token того самого користувача не відкриває її. OAuth MCP не можуть створювати чернетки. `GET /api/projects/{projectId}/outline?revisionId=11` читає прийнятий source outline без довготривалої editor session; те саме доступне MCP tool `get_outline` з `docs:read`.

## WebSocket для frontend

`webSocketPath` із create веде на `/api/editor-sessions/{id}/lsp`. Browser передає два subprotocols: `typstoria.editor.v1` і `ticket.<ticket>`. Ticket одноразовий, чинний 30 секунд; новий видає `POST /api/editor-sessions/{id}/ticket`. Bearer у URL не передається. Origin має точно відповідати дозволеному frontend origin. Від’єднання WebSocket закриває workspace; для нового з’єднання створюється нова session.

Використовуйте лише `files[].uri`, наприклад `typstoria://editor/<uuid>/files/5`. Фізичні шляхи host і внутрішні file URIs не публікуються. Proxy підтримує initialize/initialized, didOpen/didChange/didClose, completion, hover, definition, formatting і documentSymbol. Зміни — full text; didChange.version має дорівнювати попередній версії + 1. Довільні executeCommand, workspace configuration та читання зовнішніх URI заблоковані. JSON-RPC помилки повертаються в `error`, REST — через звичайний envelope API.

Кожне редагування змінює внутрішнє покоління всього workspace. Completion, formatting, definition та outline повторно використовують відкриті в Tinymist буфери. Новий процес для точного знімка запускається при запиті діагностики або при активній WebSocket-підписці на діагностику. Старі query results і diagnostics не видаються як поточні; запит до застарілої версії повертає `409`. Оскільки Tinymist може надсилати diagnostics без version, backend після короткого debounce перезапускає engine на фіксованій копії поточних буферів. До отримання актуальних diagnostics відповідь містить `pending: true`.

Ліміти: 2 сесії на власника, 4 на API process, 10 хвилин без активності, максимум 1 година. Tinymist працює без мережі у Bubblewrap/systemd cgroup: 512 MiB RAM, 32 tasks, обмежений runtime; project source доступний лише в ізольованій копії. Контекстні матеріали не потрапляють до LSP. Максимальний WS message — 8 MiB, native reply — 2 MiB, до 16 native requests одночасно. Preview проходить через спільну обмежену compile queue, по одному pending preview на session; доступ до PDF діє до 10 хвилин і припиняється при закритті session. Accepted PDF залишається окремим результатом компіляції прийнятої ревізії.

## Середовище запуску й масштабування

Обидва режими виконують той самий LSP-протокол та використовують спільні правила авторизації, доступу до файлів і версій буферів.

- **macOS** за замовчуванням вибирає Docker. Зберіть локальний образ один раз у корені backend: `docker build -t typstoria-tinymist:0.14.6 deploy/tinymist`. За потреби явно задайте `TINYMIST_RUNNER=docker` і `TINYMIST_DOCKER_IMAGE`. Docker CLI береться з `TYPST_DOCKER_BINARY_PATH`. Образ збирається для ARM64 і AMD64 із перевіркою SHA-256 релізних файлів. API використовує вже наявний образ за його ID та запускає контейнер із лімітами, вимкненою мережею й доступом лише для читання до матеріалізованих файлів проєкту та каталогу. Зупинка сесії прибирає контейнер. Вбудований таймер також обмежує час життя контейнера, якщо API завершився аварійно.
- **Linux** за замовчуванням використовує користувацький systemd, Bubblewrap, prlimit і `TINYMIST_BINARY_PATH`. Docker можна вибрати явно на довіреному локальному хості. Docker-сокет належить хостовому процесу й не передається контейнеру.

Сесії обмежені на рівні API-процесу. Якщо працює кілька реплік, маршрутизація має спрямовувати створення сесії, REST-запити та WebSocket одного браузерного клієнта на ту саму репліку. Після втрати репліки клієнт створює нову сесію і повторно передає незбережені буфери. Ліміти процесу локальні для репліки, тому її кількість і ресурси хоста визначають сумарну місткість. Спільний ліміт акаунта між репліками потребуватиме окремого механізму розподілу квот. Для PDF-прев’ю також потрібні Typst і compile worker.

Перевірка Docker-режиму з реальним Tinymist: `TEST_TINYMIST_DOCKER_IMAGE=typstoria-tinymist:0.14.6 npm run test:integration -- editor.spec.ts` після міграцій у тестовому PostgreSQL.

## GitHub: конфігурація без обов’язкового підключення

Якщо налаштування GitHub порожні, API стартує, `GET /api/integrations/github` повертає `configured: false`, а backup worker не робить зовнішніх запитів. Для майбутнього реального підключення потрібні всі змінні з `.env.example`: `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_TOKEN_ENCRYPTION_KEY`, `GITHUB_WEBHOOK_SECRET`.

Для вебінтерфейсу встановіть **Setup URL** і **Callback URL** GitHub App на `<frontend-origin>/integrations/github/callback`. Вимкніть **Request user authorization (OAuth) during installation**, щоб спочатку отримати ID встановлення через Setup URL, а потім провести авторизацію через Callback URL. **Redirect on update** потрібен для повернення після оновлення доступу до репозиторіїв наявного встановлення.

App потребує repository Contents: read/write і Metadata: read; користувач також повинен мати push-доступ до обраного repo. Використовується GitHub App з user authorization; сервер доводить доступ користувача до installation і перевіряє, що installation належить саме цьому App. Потрібен ініціалізований репозиторій; повністю порожній repo GitHub може відхилити через Git API.

PEM тримайте поза uploaded source і каталогами, доступними sandbox (наприклад `.local/secrets/github-app.pem`, mode 600). Encryption key — 32 випадкові байти в base64url. User/refresh tokens зберігаються AES-256-GCM encrypted і не повертаються API. Installation token короткочасний і обмежений одним repository. Webhook secret — щонайменше 32 символи; URL `/api/integrations/github/webhook`, підпис `X-Hub-Signature-256` перевіряється над точними raw JSON bytes.

## GitHub: основні запити після налаштування App

1. `GET /api/integrations/github/install-url` видає `installUrl`, `authorizeUrl`, одноразовий `state` на 10 хвилин. Frontend проводить installation/authorization і передає callback-параметри через `POST /api/integrations/github/connect`: `{ "code": "...", "state": "...", "installationId": "12345678" }`. State прив’язаний до того самого web token; installationId і repositoryId — **десяткові рядки**, на відміну від внутрішніх integer IDs.
2. `GET /api/integrations/github/repositories` дає доступні репозиторії. `GET /api/projects/{projectId}/backup/contents?includeContext=false&includeAnnotations=false` показує склад і кількість коментарів перед публікацією.
3. `PUT /api/projects/{projectId}/backup`:

   ```json
   {
     "repositoryId": "12345678",
     "branch": "typstoria/my-document",
     "includeContext": false,
     "includeAnnotations": false,
     "acknowledgePublicRepository": false,
     "enabled": true
   }
   ```

   Для наявної гілки передайте `existingBranch: true`. API репозиторіїв повертає `defaultBranch`, а `GET /api/integrations/github/repositories/{id}/branches` повертає доступні гілки. Копія на наявній гілці займає папку `typstoria-project-<id>/`; решта дерева зберігається. Для нової гілки використайте prefix `typstoria/`; копія в ній займає корінь. Для public repo потрібне явне `acknowledgePublicRepository: true`. При повторному налаштуванні передайте `expectedVersion` із поточного target. Зміна repo/branch починає нову серію; зміна includeContext або includeAnnotations також потребує нової branch, бо вже опублікована історія залишається в GitHub. Version позначає серію, а enabled toggle не створює нової серії.

4. Запустіть `npm run worker:backup:dev` (production — `npm run worker:backup`). Worker сам знаходить прийняті ревізії, починаючи з поточної на момент створення серії. Для явного запуску — `POST /api/projects/{projectId}/backup/runs` з `{}` або `{ "revisionId": 12 }`. Повтор повертає ту саму задачу. `GET .../runs/{runId}` показує status, commitSha/commitUrl або errorCode.
5. При `conflict` backend зупиняє цю серію й не перезаписує чужий commit. Відновіть очікувану remote head або налаштуйте нову branch; після усунення причини можна викликати `POST .../runs/{runId}/retry`. Retry не дозволяє force-push. Failed/conflicted рання ревізія блокує пізніші в тій самій серії.
6. `DELETE /api/projects/{projectId}/backup` вимикає наступні записи. `DELETE /api/integrations/github` від’єднує весь App account локально, очищає tokens і вимикає targets. Remote commits зберігаються.

## Склад snapshot та надійність backup

Кожний backup — повне portable дерево прийнятої ревізії у форматі P7: manifest, source/resources; context text і materials додаються лише з `includeContext: true`. Коментарі додаються за окремою згодою `includeAnnotations: true`. Черга фіксує їхній стан для поточної прийнятої ревізії. Зміна, закриття або видалення коментаря може створити наступний коміт для тієї ж ревізії. Для старіших ревізій, які ще не мали знімка, бекап зберігає стан документа. Drafts, proposals, account secrets і внутрішня історія не експортуються. `.github/` paths відхиляються. Спільний transfer limit — 64 MiB. Binary blobs передаються через Git Data API; незмінені blobs повторно не завантажуються.

Remote branch оновлюється атомарним GraphQL `updateRefs` із `beforeOid` і `force: false`; окрема нова гілка має незалежну історію. На наявній гілці бекап додає коміт поверх поточного HEAD і зупиняється при сторонніх змінах у папці проєкту. Збережений candidate commit SHA дозволяє відновити результат, якщо remote прийняв commit, а відповідь загубилася. Репозиторій не clone/pull-иться і не використовується як джерело прийнятих локальних змін.

Черга у PostgreSQL: до 200 pending runs загалом, 20 на власника; до 2 running загалом і 1 на проєкт. Worker має lease 180 секунд, execution timeout 120 секунд, до 3 автоматичних спроб для тимчасових помилок. Перед публікацією повторно перевіряються lease, target, власник, GitHub connection, права й privacy repo. Відкликання OAuth, видалення/suspend installation та вилучення repo з installation вимикають backup. Пізня OAuth/refresh відповідь не відновлює скасоване підключення.

Для відновлення з наявної гілки заархівуйте лише папку проєкту командою `git archive --format=zip -0 <commit>:typstoria-project-<id> > project.zip`. Для окремої гілки бекапу завантажте ZIP потрібного коміту або виконайте `git archive --format=zip -0 <commit> > project.zip`. Імпортуйте архів у Typstoria, щоб створити новий проєкт зі складом цього коміту. Наявні ліміти ZIP-імпорту можуть бути нижчими за ліміт GitHub-бекапу.

## Перевірки та межі готовності

Unit tests перевіряють encryption/tamper, branch/ID policy, Git object hashes, App JWT і атомарний push. PostgreSQL integration tests покривають editor ownership/CAS, WebSocket tickets/Origin/revocation, stale responses/diagnostics, draft preview та реальний Tinymist; GitHub — контрольований HTTP transport із перевіркою OAuth state, installation proof, snapshots/context, binary reuse, remote conflict, втраченої відповіді, stale lease, disconnect race і webhook HMAC. Це не замінює майбутню перевірку реального App і репозиторію; її відкладено за запитом користувача.

P9 включає retention/GC, навантаження й failure drills, deployment і frontend integration. Поточні ephemeral editor folders та недоступні preview blobs потребують того самого загального GC, що й інші storage artifacts.
