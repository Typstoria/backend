# Бекенд Typstoria на VPS

GitHub Actions перевіряє код, працює з тестовою PostgreSQL і перевіряє Docker-образ паралельними jobs. Публікація в GHCR починається після всіх перевірок. Після успішних перевірок пуш у `main` передає перевірений digest через SSH і оновлює бекенд на VPS. Для ручного деплою запустіть **Build backend image** з `main` і позначте `deploy_to_vps`.

## Окремий виконавець

Підготуйте непривілейованого користувача `typstoria-sandbox` із власними `subuid`/`subgid`, `newuidmap` і `newgidmap`. Rootless Docker працює в його користувацькій systemd-сесії з увімкненим lingering та cgroups v2. Додайте окремий Unix-сокет `/home/typstoria-sandbox/engine/docker.sock`, каталог `engine` і `/srv/typstoria/sandbox-work` з правами 0700 та власником `typstoria-sandbox`.

Використовуючи цей rootless daemon, завантажте Typst-образ за digest із `.env.example` і зберіть образи `typstoria-tinymist:0.14.6` та `typstoria-material-pdf:1` з відповідних каталогів `deploy/`. Перевірте, що контейнер бачить встановлені ліміти пам’яті, CPU та кількості процесів. UID і GID бекенд-сервісів збігаються з акаунтом виконавця. Обчислювальні контейнери запускаються без мережі та зі змонтованими на читання робочими файлами відповідної задачі.

## Встановлення

Установіть `deploy/compose.backend.yaml` у `/srv/typstoria/backend/compose.yaml` та `deploy/publish-backend.sh` у `/usr/local/libexec/typstoria/publish-backend`. Файли має контролювати root. `typstoria-deploy` отримує доступ до цього скрипта через gateway із примусовою командою `deploy-backend`, прив’язаною до окремого backend-ключа.

Створіть `/srv/typstoria/backend/secrets.env` з режимом 0600. Задайте `POSTGRES_PASSWORD`, `DATABASE_URL` з хостом `db`, `TYPSTORIA_RUNTIME_UID`, `TYPSTORIA_RUNTIME_GID` і реквізити Mailjet. Для Compose використайте `TYPST_RUNNER=docker`, `TINYMIST_RUNNER=docker`, `MATERIAL_PDF_RUNNER=docker` і `TYPST_DOCKER_BINARY_PATH=/usr/local/bin/typstoria-rootless-docker`. Робочі каталоги задайте через `COMPILE_WORK_PATH` та `EDITOR_WORK_PATH` окремими підкаталогами `/srv/typstoria/sandbox-work/`. Compose направляє API на `127.0.0.1:3000`. Nginx передає заголовки проксі через шлюз `172.30.57.1`, який вказано як точне значення `TRUST_PROXY`.

Для MCP потрібні публічний HTTPS origin і `MCP_OAUTH_COOKIE_KEY`. Для production-інтеграції з GitHub потрібні окремі GitHub App і PEM-файл, доступний API й backup worker. Google-вхід потребує узгодженого публічного Client ID та дозволеного origin у Google Cloud.

## Реліз і відновлення

Деплой запускає PostgreSQL, готує сховища, застосовує міграції та перевіряє API. Перед оновленням скрипт зупиняє застосунок і робить локальну копію БД та файлів. Зберігайте додаткові резервні копії поза VPS. У разі збою після початку міграції файл `.migration-in-progress` фіксує digest. Перевірте її стан перед повтором цього digest. Перед перемиканням на попередній образ перевірте сумісність БД або відновіть узгоджену копію.
