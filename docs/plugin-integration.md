# Защищённая интеграция плагинов

Meet предоставляет проверенные платформенные факты и доступ только к собственным активациям плагина. Он не определяет бизнес-разрешения плагина. Для нового pluginId, использующего имеющиеся возможности, достаточно регистрации, конфигурации и отдельного credential; изменения исходников платформы не требуются.

Каталог и активация: [plugin-ui-integration.md](plugin-ui-integration.md), [plugin-activation.md](plugin-activation.md); окна: [floating-windows-and-plugin-integration.md](floating-windows-and-plugin-integration.md); браузерный API: [frontend-sdk](https://github.com/dwspurpleteam/frontend-sdk/blob/HEAD/README.md).

## Ответственность и доверие

Registry/Manager определяют pluginId, выбранные version/registry, frontend URL и состояние активации. Meet проверяет room-member token, identity, текущие membership/role/permissions, permission epochs/revocation и связь Room SID с активацией. Redis хранит hash grants с TTL, MongoDB — roster observation counter; LiveKit предоставляет текущие participant facts и состояние звонка. Plugin backend вычисляет бизнес-права и eligibility самостоятельно.

Реализации: `PluginContextService`, `PluginServiceAuthService`, `PluginRosterVersionService` и routes в `meet-ce/backend/src`; iframe bridge — в `meet-ce/frontend/projects/shared-meet-components`. Browser claims не используются как authoritative subject/role/permissions. Положительного межзапросного authorization cache нет. Проверенные данные переиспользуются внутри запроса; финальный SID сверяется после authority reads, чтобы исключить сменившийся звонок.

## Конфигурация

`MEET_PLUGIN_INTEGRATION_CONFIG_FILE` указывает на read-only JSON, валидируемый при старте:

```json
{
  "schemaVersion": 1,
  "plugins": [{
    "pluginId": "example",
    "serviceKeyFile": "/run/plugin-secrets/example-key",
    "allowedSources": ["docker:example"],
    "scopes": ["grant.verify", "call.roster.read", "call.lifecycle.read"]
  }]
}
```

В deployer добавьте запись в `app.integration.plugins` в настройках Meet. Укажите ключ в поле `serviceKey` в формате GitSail `ENC[...]`. GitSail расшифрует его при создании JSON. Если ключ хранится в отдельном файле, укажите только `serviceKeyFile`, как в примере выше

Для каждого плагина создайте свой ключ из 32 случайных байтов в base64url без заполнения. Meet отклоняет повторяющиеся ключи и ключ администратора. Выдавайте только нужные права

В `allowedSources` укажите IP адреса или имя сервиса в сети Docker, например `docker:example`. Meet сверяет адрес TCP соединения с адресами сервиса при каждом запросе. Заголовки прокси на проверку не влияют. Если DNS недоступен, Meet отклоняет запрос

Meet получает адрес из сохранённого для активации frontend.url-web выбранной версии Registry. Например, для https://meet.example.org/apps/example/ адрес API равен https://meet.example.org/apps/example/api/v1. Путь api/v1 разрешается относительно каталога страницы средствами URL. Для каталога в манифесте нужен завершающий слеш. В ответе apiBaseUrl не содержит завершающего слеша. При проверке токена Meet сверяет адрес повторно. Для выдачи необходимы ACTIVE и право grant.verify. Удалите старые поля launchEnabled и apiBaseUrl из конфигурации перед обновлением. Сервисные ключи, scopes и ограничения источника остаются политикой доступа Meet. Секрет активации Manager разрешает операции StreamAPI и не даёт прав на API Meet.

## HTTP contracts

Пути относительны существующему base path Meet (в deployment — `/meet`). Формы запросов/ответов: [host.schema.json](https://github.com/dwspurpleteam/plugins/blob/HEAD/plugin-quiz/contracts/v1/host.schema.json), [host.openapi.json](https://github.com/dwspurpleteam/plugins/blob/HEAD/plugin-quiz/contracts/v1/host.openapi.json). Каталог `v1` не меняет secure `schemaVersion:2`; control/business contracts версионируются отдельно.

| Method / path | Authentication / authorization | Данные |
|---|---|---|
| `POST /internal-api/v1/rooms/:roomId/plugin-activations/:activationId/launch-context` | `X-Room-Member-Token: Bearer …`; current access, `meetingJoin`, SID, ACTIVE activation и trusted destination | Только JSON `{ "schemaVersion": 2 }`, без query; ответ `SecureLaunchContext` |
| `POST /internal-api/v1/plugin-services/activations/:activationId/grants/verify` | `Authorization: Bearer <per-plugin credential>`, scope `grant.verify`; credential и grant одного plugin | Только JSON `{ "accessToken": "…" }`; ответ — текущие platform facts |
| `GET /internal-api/v1/plugin-services/activations/:activationId/roster` | Service bearer + `call.roster.read`; Manager ownership и ACTIVE | Без callId/query/body; минимальные current sessions/facts, version/freshness |
| `GET /internal-api/v1/plugin-services/activations/:activationId/lifecycle` | Service bearer + `call.lifecycle.read`; собственные ACTIVE/STOPPED | Binding из Manager; ACTIVE/ENDED и доступные room/end metadata |

Все ответы `Cache-Control: no-store`; correlation ID серверный. Ошибки: `422 INVALID_REQUEST`, `401 AUTHENTICATION_REQUIRED`, `401 INVALID_SERVICE_CREDENTIAL`/`INVALID_GRANT`, `403 ACCESS_DENIED`/`SCOPE_DENIED`, `404 BINDING_NOT_FOUND`, `503 AUTHORITY_UNAVAILABLE`. Raw dependency messages и credentials не раскрываются.

Grant — opaque random 256-bit значение. Redis хранит hash и binding: pluginId, activationId, roomId, runtimeCallId, session/subject, выбранные version/registry, audience (`apiBaseUrl`) и источник доступа. TTL ≤ 300 с и source token expiry. Verify повторно проверяет текущий доступ, исходную session/epochs/revocation и Manager. Credential B не проверяет grant A, даже если API обоих плагинов на одном HTTPS origin.

`roomId` — room name, `runtimeCallId` — LiveKit SID/Manager callId. Subject выводится из verified account userId или personal-member memberId в plugin/call scope; account имеет приоритет. Anonymous получает session-scoped identity. Names, IP, browser role/participantId не являются authority. Передаются current `platformRole`, `platformPermissions`, `identity.kind/identified`; roster не фильтруется по бизнес-правилам плагина.

## Roster и lifecycle

Roster не содержит display names, profiles, access links или business eligibility. Mongo counter на SID резервируется **до** чтения roster с majority write concern. Версии монотонны с пропусками, до `Number.MAX_SAFE_INTEGER`; consumer применяет только большую версию для того же call. `capturedAt`/`observedAt` ограничивают интервал сборки, не удостоверяют атомарный исторический census. Counter не имеет TTL и не сбрасывается при restart/Redis loss. После Mongo restore нужно восстановить high-water marks либо завершить затронутые звонки, прежде чем выдавать версии consumer с сохранённым snapshot.

Lifecycle разрешён для собственных STOPPED activations, включая Manager route cleanup и stop-before-activate tombstones. Ownership/call binding проверяются по Manager; произвольный caller-provided callId не допускается. Только полный успешный LiveKit `listRooms()` по точному SID подтверждает ACTIVE/ENDED. При неизвестном endedAt consumer сохраняет первое подтверждение. Unknown Manager binding, 404, timeout или dependency failure **не означают ENDED**. Плагин может продолжить retention после закрытия SDK без доступа к произвольным звонкам.

## Iframe и secure context v2

```mermaid
sequenceDiagram
    participant UI as Plugin iframe
    participant H as Meet frontend
    participant B as Meet backend
    UI->>H: PluginGetLaunchParams + activationId + MessagePort
    H->>H: source / document proof / registration / generation
    H->>B: launch-context + room-member token
    B->>B: current access / activation / SID / destination; Redis grant
    B-->>H: Secure context v2
    H-->>UI: Correlated result только через MessagePort
```

Sandbox: `allow-scripts allow-downloads`, referrer policy `no-referrer`. Exact iframe source и opaque `origin:null` необходимы, но не удостоверяют документ: WindowProxy сохраняется после navigation.

Host загружает **точный зарегистрированный HTML** через `credentials:omit`, `cache:no-store`, `redirect:error`, проверяет HTML, конечный URL и generation. Entry помещается в sandboxed `srcdoc` с base URL и random 256-bit meta `plugin-document-nonce`. SDK подтверждает document proof. Без proof можно инициировать загрузку зарегистрированного entry, но нельзя получить grant. Proof не передаётся в URL/window.name и не наследуется посторонним документом после navigation. Registered HTML и script dependencies доверены поставке: модель не защищает от вредоносного зарегистрированного кода.

Для cross-origin entry нужен CORS для trusted Meet origin; opaque scripts/assets/API требуют поддержки `Origin:null` без cookies. CORS сам по себе не удостоверяет пользователя. Разные API prefixes одного origin дополнительно изолируются plugin/audience/activation bindings.

Запрос/ответ v2 коррелируются по независимым random requestId/nonce, version и activation. Свежий MessageChannel на запрос, exact parent HTTPS targetOrigin; credentials не отправляются wildcard reply. Guards по activation/call/session/token/generation и cleanup отменяют stale async operations при navigation/закрытии/смене контекста. SDK ограничивает 32 pending requests и default timeout 5 с. Refresh выдаёт свежий grant при неизменных plugin/activation/room/call/session/subject/destination; role/permissions могут меняться.

Оба режима используют [getLaunchParams v2](https://github.com/dwspurpleteam/specs/blob/feature/42/secure-launch-spec/specs/plugin-frontend-sdk/plugin-frontend-sdk-spec-v2.0.md). Базовый запрос без activationId получает через порт только call, user и session, без загрузки srcdoc и обращения к backend. Расширенный запрос добавляет к ним поля SecureLaunchContext. Обновляйте Meet, Attendance и Quiz вместе. Старые ответы через window удалены.

## Тестирование

Backend Jest/Ajv integration использует настоящие Redis 7 и MongoDB 8, но Manager/LiveKit peers — fixtures. Покрыты schemas, credentials/scopes, grant/plugin/activation/SID isolation, downgrade/revocation, STOPPED lifecycle/route cleanup, stop-before-activate, dependency errors без ложного ENDED и destination validation. Angular/Karma/ChromeHeadless tests проверяют iframe navigation/reload, sibling spoof, exact source, stale async cleanup и базовый запуск.

```sh
pnpm install --frozen-lockfile
pnpm run build:typings
pnpm --filter @openvidu-meet/backend run build
pnpm --filter @openvidu-meet/backend run test:types
pnpm --filter @openvidu-meet/backend run lint
pnpm --filter @openvidu-meet/backend run test:unit
pnpm --filter @openvidu-meet/backend run test:integration-quiz-host
pnpm --filter @openvidu-meet/frontend run lib:build
pnpm --filter @openvidu-meet/frontend run build
pnpm --filter @openvidu-meet/frontend run test:unit:lib
pnpm --filter @openvidu-meet/frontend run lint
```

Integration env `QUIZ_TEST_MONGO_URI` и `QUIZ_TEST_REDIS_URL` должны указывать на **отдельные disposable** Mongo/Redis. Названия test script/env сохранены, хотя production integration универсальна. Suite создаёт отдельную Mongo DB и очищает тестовый Redis; shared/production Redis недопустим. Точные CI commands/env: `.github/workflows/quiz-host-test.yaml`, `quiz-host-frontend.yaml` (Node 24.15, pnpm 11.8; backend runner Ubuntu 24.04).

Для source `3f918195cabedca9ed178c34b5d305edadae1784` подтверждены успешные [host backend CI](https://github.com/dwspurpleteam/openvidu-meet/actions/runs/49016325033), [host frontend CI](https://github.com/dwspurpleteam/openvidu-meet/actions/runs/49016325148), [backend integration](https://github.com/dwspurpleteam/openvidu-meet/actions/runs/49016330437), [frontend E2E](https://github.com/dwspurpleteam/openvidu-meet/actions/runs/49016330507). Широкий frontend run: 413 passed, 3 skipped, 2 прошли после retry; эти общие тесты не следует выдавать за отдельное покрытие плагинов.

Реальная связка Manager/Registry/LiveKit/StreamAPI с минимальным вторым pluginId проверена [полным Quiz harness](https://github.com/dwspurpleteam/plugins/blob/HEAD/plugin-quiz/docs/testing.md): same-origin prefixes, refresh, foreign grants/activation, missing scope и current role revocation. Там же подтверждён targeted Attendance regression без изменения его SDK. Это не означает настоящие peers в unit suite. Покрытие строк и условий не измерялись; production rollout/firewall не проверялись CI. Инфраструктурные требования: [deployer](https://github.com/dwspurpleteam/deployer/blob/HEAD/docs/quiz-deployment.md).
