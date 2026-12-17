# Browser profile customization

**Обсудить страницу с агентом.** Внизу управляемой панели нажмите «Кадр в чат». В черновике исходного чата появится JPEG показанной области страницы; добавьте вопрос и отправьте сообщение сами. Перед отправкой можно удалить вложение. Кадр может содержать видимые персональные данные. Команда не прикладывает адрес, историю или невидимое содержимое страницы и недоступна в личном браузере. Снимок фиксирует момент, а не привязывает последующие действия агента к старым координатам.

Settings → Browser → Profile and privacy applies to every Enki chat. The existing
fast / human interaction selector remains independent of the environment profile.

Three editable presets are available: standard (the existing embedded Chromium),
compatibility (installed Chrome, ordinary window, reduced automation markers and
150 ms additional action pacing), and private (fresh temporary profile, DNT,
restricted direct WebRTC UDP, blocked Service Workers). Selecting/resetting a
preset edits the form; Save applies it. Browser choice does not touch a personal
Chrome profile. Persistent data remains separated by chat and browser engine.

Options include language, timezone, site theme/reduced motion, persistent or
temporary storage, optional automation-marker reduction, Service Workers, DNT and
WebRTC UDP policy. Pacing is a bounded additional pause before agent actions;
observations and manual input do not wait. Stale-frame/mode/permission checks stay
in place after the pause. Emulation still restricts agents to mouse/keyboard tools.
Manual clicks and drags in the embedded projection are tied to the displayed
image. If the page repaints before input is dispatched, wait for the updated
image and click again; the old event is not replayed.

Native Desktop accepts only a bounded settings envelope from its main window.
The daemon validates keys, enums, types, language/timezone and the 0–1000 ms delay.
No arbitrary launch arguments, executable paths, credentials or scripts are
accepted. Valid configuration is atomically replaced with mode 0600. Startup
injects the saved app preferences before attaching shared tools. New contexts
capture a settings snapshot; saving leaves all open contexts and queues intact.
The UI reports how many open browsers still use older settings. To change those,
restart browser management when their work can be interrupted. Hiding a panel or
closing one tab does not close its browser context.

Temporary profiles are removed and cleanup is awaited during normal service
shutdown. Forced OS termination can leave temporary files; this is not secure
erasure. Temporary storage does not delete agent chat history or change Hub
history collection. Persistent profiles are preserved when returning from a
temporary profile. Browser sandboxing, HTTPS validation, workspace permissions,
session isolation and the private authenticated loopback transport remain enabled.
Camera, location and notification permissions are not auto-granted.

## Вход по HTTP Basic Auth во встроенной панели

Если при ручном переходе HTTPS-сайт запрашивает HTTP Basic Auth, панель
открывает модальное окно поверх страницы с точным адресом сайта, логином и
паролем. Автозамена, заглавные буквы и проверка орфографии для этих полей и
адресной строки отключены. Пароль можно показать вручную; после попытки он
очищается, а при отказе сохраняется введённый логин. Ввод идёт через команду
настольного приложения, не через инструменты чата. Enki не сохраняет пароль
в менеджере или истории; Chromium может запомнить вход до закрытия браузерного
контекста. Запрос ограничен исходным сайтом, вкладкой и чатом, действует три
минуты; после другого перехода откройте адрес заново. Это не вход в Cloud Tasks,
не пароль прокси и не замена форме входа самого сайта. Для проверки обычный
HTTP разрешён только на loopback.

## Личная панель и отдельное окно (macOS 14+)

Нажмите «Личный браузер справа» в настройках браузера или в панели управляемого браузера. В обычном случае сайт открывается справа от интерфейса Enki. «В окно» переносит ту же панель, включая её вкладки, в самостоятельное окно. «В панель» или системная кнопка закрытия отдельного окна возвращает её вправо. Кнопка «Закрыть» в самой панели завершает личный сеанс вкладок. При переносе URL не открывается заново. Сайты работают в системном WKWebView, не в потоке кадров агента, без Tauri IPC, Playwright или MCP.

Есть адресная строка, переходы и перезагрузка, несколько вкладок, масштаб страницы, узкая область 390 px и инспекция WebKit через контекстное меню. Узкая ширина проверяет адаптивную вёрстку, не меняет user agent и не имитирует сенсорный экран. «Библиотека» позволяет сохранить закладку, открыть системные пароли или удалить cookies точного домена после подтверждения. Данные сайтов сохраняются в отдельном хранилище WebKit. Личные профили WebKit и Chromium не синхронизированы. Открытие системных паролей не обещает автоматического сохранения и подстановки пароля в WKWebView. В тестовом профиле сайтам предоставляется временное хранилище.

Нативная проверка: собрать `src-tauri/tests/fixtures/personal_surface.m` через `clang -fobjc-arc -framework Cocoa -framework WebKit` и запустить в графическом сеансе macOS. Проверяет исходную страницу, DOM, скролл, вкладку, узкий режим и отсутствие Tauri API после переноса. Не использует пользовательские пароли. `ENKI_SURFACE_TEST_MP4` принимает локальный синтетический ролик для проверки декодирования с выключенным звуком.

## Личный браузер и менеджер паролей (macOS)

«Настройки → Браузер → Менеджер паролей → Открыть личный браузер» открывает
обычное окно установленного Chromium Enki. После входа примите предложение
сохранить пароль. При следующем посещении сайта Chromium может подставить
сохранённые данные; если есть несколько аккаунтов, выберите нужный. Кнопка
«Управлять паролями» открывает штатную страницу, где можно добавить, изменить
или удалить запись.

Личное окно имеет отдельный постоянный профиль `personal-browser`: оно не
открывается через Playwright, не передаёт пароли в Enki Runtime или Hub и не
наследует настройки браузера агента. Chromium использует штатное хранилище
и системную связку ключей, без тестовых параметров Playwright. Входы, cookies
и пароли личного окна не переносятся в панель чата или обычный профиль Chrome.
Это изоляция от инструментов браузера Enki, не защита от программ с полным
доступом к этому пользователю ОС. Первый запуск требует установленного
Chromium Enki («Настроить и проверить»). Windows и Linux пока не поддерживаются.

Изолированный тест `test/personal-passwords.mjs` проверяет ручное добавление
фиктивных данных в штатном менеджере, автоподстановку после перезапуска и
отсутствие результата в отдельном профиле. Связка ключей владельца в тесте не
используется.

## Микрофон для сайтов

В разделе «Настройки → Браузер → Профиль браузера» запоминание разрешения
включено по умолчанию, но список доверенных сайтов сначала пуст. Введите
HTTPS-адрес сайта без пути (например, `https://voice.example.org`), нажмите
«Сохранить профиль». Для уже открытого браузера перезапустите браузерную службу,
когда ей можно прервать работу. После этого браузер не спрашивает разрешение
повторно для указанных адресов. Поддомены и другие порты не наследуют доступ;
обычный HTTP поддерживается только для адресов loopback.

Настройка общая для браузеров чатов на устройстве, в том числе временных
профилей. Доверенный сайт может запросить запись без нового подтверждения даже
в ходе работы агента. Если убрали сайт или выключили запоминание, перезапустите
службу, чтобы закрыть старые вкладки и завершить активную запись. Это не меняет
системный доступ к микрофону, не выбирает устройство и не влияет на диктовку Enki.
На стенде `test/preferences.mjs` используется синтетическое аудиоустройство;
доступ к физическому микрофону зависит от настроек ОС.

Automation-marker reduction presents the managed browser as an ordinary Chrome
profile for a normal user. It hides the `navigator.webdriver` automation feature
and banner; replaces the service `HeadlessChrome` token with the version actually
read from the launched executable in both `User-Agent` and the Sec-CH-UA client
hints (brand list, platform, full version); enables real Metal GPU rendering and
native display scaling on macOS; and, before any site script runs, adds the
ordinary `window.chrome` object, standard PDF plugins/MimeTypes and plausible
screen/outer-window metrics to the hidden embedded surface. The replacement UA
version is only taken from `--version` of the executable that will really run
(cached per runtime); an unparseable result keeps the stock identity. Client
hints are re-asserted per page over one attached CDP session because Chromium
reverts emulation when the client detaches. This reduction does not fake IP or
geolocation, does not modify the OS itself and is not a guarantee: advanced bot
detectors can still observe the CDP Runtime/Console activity the agent needs to
drive the page, and the first request of a site-opened popup can race the hint
re-application. Chromium's native implementation is visible in
[Navigator source](https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/core/frame/navigator.cc).
Installed Chrome and ordinary windows are supported launch options; compatibility
with a particular Chrome version/site still depends on that browser and site.
See the [Playwright launch/context API](https://playwright.dev/docs/api/class-browsertype#browser-type-launch-persistent-context).
No CAPTCHA solving, login workaround or access restriction bypass is added.
DNT requests cooperation from a site; it is not a tracker blocker. WebRTC policy
may affect calls, and blocking Service Workers may affect offline applications.

## Implementation details

With the reduction enabled the hidden surface launches the full Chromium
binary in its new headless mode (the "chromium" channel) instead of the
stripped headless-shell build, so feature-presence probes see the same engine
an ordinary window uses; installed Chrome keeps its own channel.
Reduction now also normalizes the visible headless identity. The user-agent
carries only the reduced `Chrome/<major>.0.0.0` build token that desktop Chrome
itself sends since UA-Reduction; the full observed build version appears only
in Sec-CH-UA client hints (`fullVersionList`/`uaFullVersion`), and installed
Google Chrome adds its own brand. `navigator.userAgentData` is defined before
any site script runs (init script), so the brand list is correct from the
first synchronous read and does not wait for the CDP override that keeps the
request headers matching. The observed version is cached keyed by the exact
executable path plus its size and mtime, so a Chromium upgrade forces a fresh
read instead of an eternally stale UA. Real-runtime smoke showed
`navigator.webdriver=false`, the reduced ordinary User-Agent in both JS and
request headers, a matching Sec-CH-UA brand list (no `HeadlessChrome` brand),
full `uaFullVersion`, `macOS` platform hint, Metal WebGL renderer, 5 PDF
plugins with `PluginArray` presentation, `window.chrome`, screen 1512x982 with
a smaller available area, outer window larger than the viewport and 2x device
scaling; cache invalidation was verified by touching the executable. The head
`denied/denied` notification pair (a headless tell) now reports the ordinary
`default`/`prompt` desktop state.

The CDP surface itself was measured, not assumed: through the real daemon and
connected Playwright MCP client (navigate + snapshot + evaluate load), the
console Error-stack serialization traps that `Runtime.enable` would fire stay
false at first load and after the CDP machinery is exercised, no automation
globals (`__playwright__binding__`, cdc_*, driver, selenium) appear on the
page, and sixty consecutive driver evaluations produce no main-thread rAF
gaps. A guard test keeps the stealth and daemon sources free of
`Runtime/Console/Log/Page.enable`, console/pageerror subscriptions, route
interception and `exposeBinding`, which are exactly what turns those leaks on.
Detectors that profile the raw timing of heavy per-action evaluation can still
statistically notice a driver; Windows/Linux runs remain unclaimed.

Reproduce the opt-in daemon check using read-only dependencies/browser binaries
from an installed runtime; the runner creates and removes its own temporary root:

```sh
node src-tauri/resources/browser/test/preferences.mjs /absolute/runtime/current /absolute/browser-cache --chrome
```

Omit `--chrome` if Google Chrome is not installed. Rendering fixture:
`/test/fixtures/browser-settings.html` on a disposable Vite server. Neither test
requires inference or navigates to an external website.

## Производительность панели

Панель и окно наблюдения запрашивают только служебные данные, когда JPEG
не изменился. Кадры не переиспользуются между вкладками и чатами. Контекст
Chrome остаётся открыт, но снятие кадров отдельной вкладки выключается через
6 секунд, если её никто не наблюдает. Скрытая панель не опрашивает кадры;
при возврате сразу запрашивает свежий. Контент при этом продолжает работать.

Метка «Вы» показывает координаты ручного ввода, а не подтверждение от сайта. После клика, перетаскивания, ввода текста или клавиши панель обновляет изображение результата. Если служба не подтвердила клик, панель не передаёт набранный следом текст, вставку, копирование и клавиши в прежнее поле. Дождитесь свежего кадра и нажмите нужное поле ещё раз либо нажмите Tab для перехода к следующему элементу. Уже стоявшие в очереди клавиши и текст не воспроизводятся. Shift+Tab возвращает фокус интерфейсу Enki. Если видеопоток замолчал после первого кадра, открытая панель раз в две секунды сверяет изображение со снимком страницы. Ввод, отправка формы и навигация не повторяются. Если запрос fetch/XHR основного документа к своему источнику получил HTTP 429, панель временно предупреждает об ограничении частоты запросов. Срок блокировки определяет сайт, а не длительность предупреждения. Если изображение у указателя изменилось, нажатие отклоняется без автоматического повтора.

Изолированная проверка на настоящем Chromium (без пользовательского профиля):

```sh
node src-tauri/resources/browser/test/projection-live.mjs /absolute/runtime/current /absolute/browser-cache
```

Она сверяет объём JSON до и после устранения повторных JPEG, прокрутку по двум
осям и новый кадр при переключении вкладки. Цифры относятся к транспорту и
тестовой странице, а не к общей частоте кадров установленного приложения.

Если при перезагрузке сайт предупреждает о несохранённых данных, «Остаться» отменяет переход, а «Уйти со страницы» разрешает его. Кнопки доступны даже пока операция ждёт ответа. Решение адресовано только показанному диалогу. Текст от сайта не является инструкцией Enki.

Для прокрутки вложенного списка наведите курсор на строки списка, не нажимая их. Колесо и трекпад передают положение указателя в координатах страницы. Агенту доступен `browser_mouse_wheel` с парой `x`, `y` по свежему снимку CSS; без пары сохраняется прежняя позиция мыши. Поведение на границе прокрутки определяет сайт.

При изменении размера панели старый кадр обрезается, а не масштабируется.
Новая геометрия применяется только после перерисовки Chromium; адаптивная
страница может перестроиться, но элементы не увеличиваются вслед за панелью.
Адресная строка и кнопки вкладок не ждут нового изображения после изменения
размера или прокрутки. Служба всё равно проверяет выбранный чат и экземпляр
браузера, активную страницу при навигации и ID вкладки при её выборе или закрытии. Если агент выполняет
действие, панель сообщает об этом; переход не отправляется и не повторяется
самостоятельно. Служебная ошибка не меняет размер области страницы. Для мыши сохраняется
защита от изменения геометрии или прокрутки. Изменение пикселей только вне
области клика или выделения (например, мигающий курсор ввода) само по себе не
отменяет жест; при несовпадении под указателем обычный клик не отправляется.

В управляемой панели перетаскивание левой, средней и правой кнопкой передаётся во время движения. На анимированном холсте вместо неизменности цвета проверяются свежесть кадра, геометрия и попадание начала движения в один и тот же canvas через Chromium. При потере захвата или смене сессии нажатие освобождается; страховочный предел без движения — 5 секунд. Промежуточные движения объединяются, но начало и конец жеста не склеиваются. Окно наблюдения остаётся пассивным.

Проверка на изолированном Chromium с установленными зависимостями браузера: `PLAYWRIGHT_BROWSERS_PATH=/absolute/browser-cache node src-tauri/resources/browser/test/interaction-live.mjs`. Сверяет фактический нижний край, фокус полей, Tab и поворот WebGL-холста до отпускания кнопки.
