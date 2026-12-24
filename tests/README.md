# Проверки

```bash
npm ci --prefix client
python3 tests/parallel.py                      # все тесты, по процессу на тест
python3 tests/parallel.py test_sync test_add   # часть
npm run check --prefix client && npm test --prefix client   # типы и правила без репозитория
```

`python3 -m unittest discover -s tests -v` запускает то же по очереди. Тестам нужны
Git, Python 3.9+ и Node.js 24; клиент перед запуском собирается сам, если исходники
новее (`tests/client.py`). Все запуски берут этот Node.js через `SKILLARIUM_NODE`,
поэтому среду никто не скачивает; её загрузку проверяет `test_upgrade.py`.

Все Git-каталоги, bare remote, внешние источники, HOME и кеши создаются во
временных директориях; глобальная и системная конфигурация Git отключены.
`fake_hosting.py` воспроизводит используемую часть Gitea API (поиск, создание,
обновление, закрытие PR, автослияние для точного head) и сливает PR только
после настоящей проверки `server/policy.py`; хук `pre-receive` защищает `main`
bare remote. Управляемые сбои: потерянный ответ на создание PR, ошибка
запроса слияния, отказ в доступе.

- `test_policy.py` — правило PR: правки от любой машины, управляющие данные
  только от назначенного сервера, смешанные PR, подмена назначения в
  предложении, отдельная операция назначения, устаревший PR, удаление скилла,
  слияние обновления ветки хостингом.
- `test_server.py` — серверные команды: регистрация и автообновление через
  PR, политика подтверждения и точное одобрение, смена входящей версии,
  объединение с доработками, конфликты (текст, бинарные файлы, права),
  материалы конфликта, keep/take/detach, недоступный источник, регистрация
  собственных скиллов, неназначенная машина, передача роли с закрытием PR
  прежнего сервера, повтор публикации без дублей, блокировка, сохранность
  реестра при изменении кода.
- `test_sync.py` — клиент на Linux через `install.sh`:
  публикация через PR и получение второй станцией, новый собственный скилл,
  ignore, staged, ручные коммиты, посторонние файлы, некорректные скиллы и
  Windows-пути, параллельные станции, актуальная проверка после изменения
  main, повторы и ошибки доступа, review/approve/resolve, старый кеш, чужие
  установки; ни jq, ни flock, ни curl, ни Python клиенту не нужны.
- `test_powershell.py` — клиент на Windows через `install.ps1` (настоящие
  junction): публикация, новые/некорректные скиллы, повторы,
  подтверждение и разрешение конфликтов.
- `test_multi_library.py`, `test_project_bindings.py` — несколько библиотек и
  привязки проектов, на обеих системах.
- `test_add.py` — `skillarium add` на машине без Python: своя папка, внешняя
  ссылка, повтор прерванной регистрации; серверное обслуживание не находит
  расхождений с зарегистрированным.
- `test_upgrade.py` — настоящие движки 0.2.3 и 0.9.0 (`fixtures/skillarium-engine-*.zip`)
  обновляют себя по расписанию до текущего, который работает с прежним состоянием;
  откат на 0.9.0 и снова вперёд; компьютер, долго бывший выключенным; Node.js нет, он
  испорчен, не запускается или не выпускается для системы — и под 0.9.0, и под текущим
  клиентом; убитые загрузки продолжаются и не копят файлов; первая установка с нуля;
  приложение до 1.0 с новым движком. Нужен старый клиент: PowerShell или Bash с jq, flock, curl.
- `test_mixed_clients.py` — клиент 0.2.3 и текущий с одной библиотекой одновременно:
  на разных машинах, на одной машине и на одном клоне (общая блокировка).
- `test_migration.py` — объединение историй (обе истории, коллизии, грязные
  копии, прерывание и повтор), переключение серверного таймера с прежнего
  updater (systemctl подменён), публикация неотправленных коммитов старого
  клиента через PR.
- `test_windows_publication.py`, `test_windows_paths.py` — импорт собственных
  скиллов и правила путей Windows.
- `test_engine_layout.py` — файлы, которые вызывают расписания и старые
  приложения (`install.*`, `projects.*`): явная библиотека, переменная и конфиг,
  встроенные скиллы, режим только чтения при новом формате.
- `test_engine_install.py` — `skillarium` против `fake_releases.py` (имитация
  GitHub Releases): установка, самообновление, битый sha512, оборванная
  загрузка, откат с пропуском версии, хранение двух прежних версий, канал
  beta, выпуск, не читающий формат библиотеки; загрузка из памяти, как
  `irm | scriptblock` и `curl | bash`; задача самообновления движка 0.1.4.
- `test_server_setup.py` — `skillarium server` против `fake_gitea.py`
  (пользователи, токены, репозитории, защита веток, раннеры): создание,
  пустой репозиторий организации, существующая библиотека, чужой репозиторий,
  новый формат, служебный бот, неверный токен, повтор без изменений.
- `test_client_setup.py` — `skillarium client`: клон, ссылки, учётные данные,
  токен, введённый в настоящем терминале (`typed.py`), повтор, токен без права записи, чужой клон в папке, установщик приложения с
  неверной суммой; AppImage и пункт меню на Linux. Владелец клона после запуска
  от администратора проверяется только в таком запуске (в GitHub Actions он
  такой), иначе два теста пропускаются.
- `test_bridge.py` — библиотека с движком 0.2.3 внутри: установка текущего
  Skillarium при её синхронизации, сохранение чужого конфига, недоступный выпуск, отключение,
  перевод таймера на `current`.
- `test_library_migration.py` — `release/migrate_library.py`: движок уходит
  одним коммитом, данные и свои папки остаются, проверка PR его принимает.
- `test_release.py` — выпуск: детерминированные архивы, `feed.json`, `latest.json` от
  0.9.0 (без него или с чужим сборка отказывает), загрузочные скрипты.

Приложение: `npm test` в `app/` (сначала `npm ci` в `client/` и `app/`) — типы,
юнит-тесты (`tests/unit`, `node --test`) и Playwright-тесты интерфейса, в том числе
экрана первого запуска. `npm run test:packaged` проверяет распакованную сборку
(`npx electron-builder --dir` после `release/build_engine.py --stage`): раскладку
движка и запуск проверки обновлений — в разработческом запуске этого нет.

Собранное приложение (Windows) — как его получают пользователи, с настоящим
обновлением из GitHub Releases, но в одноразовом профиле: свой
`%LOCALAPPDATA%`/`%APPDATA%`/`SKILLARIUM_HOME`, своя пустая библиотека, свои имена
задач. Установленное приложение, библиотека, задачи и ссылки пользователя не
затрагиваются.

```powershell
powershell -File app\scripts\verify-packaged.ps1 -Version 0.1.1 -DebugPort 9333   # сборка и запуск
node app\scripts\drive-settings.mjs 9333 app\test-results\settings-verification   # настройки и скриншоты
powershell -File app\scripts\verify-packaged.ps1 -Stop                             # остановка
```

С версией ниже последнего выпуска приложение само находит его и скачивает, но
не устанавливает: скрипт запускает его с `SKILLARIUM_NO_INSTALL=1`, поэтому ни
выход из приложения, ни кнопка в окне не запускают настоящий установщик.
Без `-Version` берётся версия `package.json`, и ручная проверка в настройках
отвечает «Установлена последняя версия». `-NoBuild` перезапускает прежнюю
сборку; окно управляется через отладочный порт на 127.0.0.1.

## Нативный Windows runner

CI движка — GitHub Actions (`.github/workflows/tests.yml`, `windows-latest`):
свой runner не нужен. Ниже — как запускать то же на собственном Windows
runner Gitea: в `.gitea/workflows/tests.yml` библиотеки со встроенным движком
есть Windows job. Нужен Gitea Actions runner
на Windows с меткой `windows-latest:host`, Git, Python 3.9+ и Node.js 24 в PATH, Windows
PowerShell 5.1, Windows Script Host с VBScript и доступной службой Task
Scheduler; для задачи с Interactive logon type — вошедший пользователь runner.
Без такого runner job остаётся в очереди. Используйте отдельную одноразовую
VM/учётную запись; не подключайте рабочую станцию для непроверенных PR.

Ручной запуск из корня репозитория:

```powershell
python tests/parallel.py
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File tests/windows_native.ps1
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File tests/verify-windows.ps1
```

`windows_native.ps1` создаёт временный профиль, bare remote и каталог с
пробелами, проверяет настоящие NTFS junction, регистрацию задачи с уникальным
именем `AgentSkills-Test-*` (существующая задача пользователя не трогается),
её параметры, сохранение чужой папки и Uninstall. `verify-windows.ps1`
проверяет скрытую консоль (через PowerShell и сразу в Node.js), коды завершения,
миграцию старой задачи с сохранением расписания/учётной записи/настроек и
настоящий запуск Планировщиком. Временные файлы и задачи удаляются в `finally`.

Linux-проверки не подтверждают junction или Task
Scheduler; Windows-результат нужен отдельно. Правила защиты ветки и
автослияние настоящего Gitea проверяются на отдельном тестовом репозитории.

## Local verification and issue tracker

This repository contains a CLI client, a server-side CLI and a desktop
app, not a server application. The verification entry point is `tests/parallel.py`
above, with the native Windows scripts for junctions and Task Scheduler; the
desktop app is verified with `npm test` and, as released, with
`app/scripts/verify-packaged.ps1` in a throwaway profile (see above). No
application URL, test identity, or database is required. Linux verification can
also run in an isolated container with Git, Python, Node.js and Bash (jq, curl and
flock only for the tests that start the client of 0.2.3), using a temporary copy of the repository rather than the installed client.

Issues live on GitHub (`Seekeer/Skillarium`); never store tokens in this
repository. Close a ticket only after all its acceptance checks are complete. Live branch-protection tests require a separate test repository;
local fake-hosting results do not establish real Gitea runner availability.
