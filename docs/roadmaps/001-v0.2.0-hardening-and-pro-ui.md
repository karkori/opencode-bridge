# TODO — Evolución y Hardening de `opencode-bridge`

> **Baseline:** commit `246c941` (`main` · `karkori/opencode-bridge`)
> **Objetivo:** Iterar de forma incremental sobre la arquitectura, la robustez (P0/P1) y la experiencia de producto (UX diaria y features PRO), manteniendo código limpio, modular y verificable.

---

## Invariantes No Negociables (`AGENTS.md`)

Todo cambio que hagamos en este roadmap debe respetar estrictamente:

1. **Cero salida no-JSON-RPC en `stdout`:** todo logging va únicamente a `stderr` vía `src/logger.ts`.
2. **Cero fuga de secretos:** contraseñas, cabeceras `Basic`/`Bearer` y tokens nunca deben aparecer en logs, diffs, resúmenes ni respuestas de tools.
3. **Portabilidad macOS/Linux:** sin rutas hardcodeadas ni credenciales; usar `${PLUGIN_ROOT}` y `${PLUGIN_DATA}` en `plugin/mcp_config.json`.
4. **`session_id` explícito (`ses_...`):** prohibido el comportamiento implícito tipo `--continue` / `-c`.
5. **Superficie acotada a 7 tools visibles para el LLM:** (`opencode_list_models`, `opencode_list_sessions`, `opencode_create_session`, `opencode_prompt`, `opencode_session_status`, `opencode_fork_session`, `opencode_abort`). Cualquier helper exclusivo de la UI debe llevar `_meta: { ui: { visibility: ["app"] } }`.
6. **Handoff sin mutación de sesión:** `opencode_summarize_session` usa `client.session.generate` (out-of-band), nunca `/compact` ni mensajes añadidos al historial.
7. **Seguridad en UI:** prohibido `innerHTML` con contenido no confiable en `ui/`; construir siempre nodos DOM con `textContent`.
8. **Sin paquetes v1 deprecados:** nunca introducir `@modelcontextprotocol/sdk` ni `@opencode-ai/sdk`.

---

## Estándares de Ingeniería (Clean Code & SOLID)

Antes y durante cada fase aplicaremos estas reglas de diseño:

- **SOLID:**
  - **SRP (Single Responsibility):** cada módulo y componente tiene una única razón para cambiar (discovery, espera SSE/polling, tracking de jobs, handoff, renderizado de una vista).
  - **OCP (Open/Closed):** acciones extensibles mediante mapas/tablas y tipos discriminados en lugar de cascadas `if/else`.
  - **DIP (Dependency Inversion):** los handlers de tools y el motor de espera dependen de interfaces/puertos (`BridgeBackend`, `OpenCodeClient`, hooks) para facilitar tests unitarios aislados.
- **Funciones cortas y legibles:** objetivo **~30–50 líneas** por función, con _early returns_, anidamiento superficial y sin lógica duplicada.
- **Archivos pequeños y cohesivos:** objetivo **~250–400 líneas** por archivo. Actualmente `src/opencode-client.ts` (1.623 líneas) y `ui/panel.ts` (1.875 líneas) exceden este umbral y se dividirán en módulos enfocados (`esbuild` ya empaqueta ambos entrypoints en un único `server.mjs` y `panel.html`).

### Estructura modular objetivo

```text
src/
  opencode-client.ts          # Fachada delgada OpenCodeBridgeService (~250-350 líneas)
  opencode/
    types.ts                  # DTOs y contratos públicos (ListModelsResult, SessionStatusResult, etc.)
    waiter.ts                 # Motor unificado SSE + polling + permisos + gracia de subagentes
    jobs.ts                   # Tracking de background jobs y actividad de subagentes hijos
    handoff.ts                # Lógica de summarizeSession + plantilla unificada de handoff
  tools/
    helpers.ts                # Schemas compartidos (sessionIdSchema) y helpers de respuesta

ui/
  panel.ts                    # Entrypoint delgado: boot(), listeners del host MCP App y router de vistas
  types.ts                    # Tipos de estado y payloads UI
  state.ts                    # Estado reactivo centralizado y helpers puros de selección/workspace
  dom.ts                      # Primitivas seguras de DOM (el, iconos SVG, pills, diff seguro)
  api.ts                    # Cliente tipado sobre app.callServerTool + gestión de polling
  components/
    model-selector.ts         # Selector en cascada Provider -> Model -> Variant -> Agent
  views/
    sessions-list.ts          # Lista, filtros, agrupación por workspace y paginación
    session-detail.ts         # Detalle, permisos pendientes, compositor, diffs y mensajes
    models-view.ts            # Catálogo de modelos y Bridge Defaults
    new-session.ts            # Creación de sesión y presets
```

---

## Fase 0 — Base Modular & Deuda Estructural (Pre-refactor)

> **Meta:** Reducir el tamaño de los archivos monolíticos y eliminar duplicación antes de añadir nuevas features.

- [x] **Extraer `sessionIdSchema` compartido en `src/tools/helpers.ts`**
  - Eliminar la duplicación del regex `/^ses_[A-Za-z0-9_-]{4,128}$/` en `src/security.ts` y 5 archivos de `src/tools/` (`prompt.ts`, `session-status.ts`, `fork-session.ts`, `abort.ts`, `summarize-session.ts`).
- [x] **Dividir `src/opencode-client.ts` en submódulos `src/opencode/*`**
  - `src/opencode/types.ts`: mover interfaces de entrada/salida y `BridgeBackend`.
  - `src/opencode/jobs.ts`: extraer `formatJobInfo`, `fetchChildSessionActivity`, `listActiveBackgroundJobs` y lógica de cancelación en cascada.
  - `src/opencode/handoff.ts`: extraer `summarizeSession` y unificar la plantilla de handoff compartida con `src/tools/summarize-session.ts`.
  - `src/opencode/waiter.ts`: unificar `enqueueAndWait` y `waitUntilSessionSettles` en un único motor parametrizado (`waitForSessionTurn`), evitando mantener dos bucles SSE + polling paralelos.
- [x] **Modularizar `ui/panel.ts` en `ui/{types,state,dom,api}.ts`, `ui/components/` y `ui/views/`**
  - Extraer primero utilidades puras (`types.ts`, `dom.ts`, `state.ts`) y el componente reutilizable `components/model-selector.ts`.
  - Separar cada pestaña/vista en `views/` manteniendo funciones cortas de renderizado.
  - Verificar que `npm run check` (`tsc`, `tsc -p tsconfig.ui.json`, `eslint`, `vitest`, `build`, `agy plugin validate --strict`) pasa sin cambios de comportamiento.
- [x] **Configurar Prettier y `format:check` en la suite de verificación**
  - Añadidos `.prettierrc.json`, `.prettierignore`, `eslint-config-prettier` y scripts `npm run format` / `npm run format:check` integrados en `npm run check`.

---

## Fase 1 — Estabilización & Hardening (Bugs P0 y P1)

> **Meta:** Cerrar todos los fallos de fiabilidad, seguridad y UX detectados en la auditoría.

### P0 — Críticos

- [x] **[P0] Visibilidad y resolución de permisos pendientes en UI (`wait: false`)**
  - Renderizar `detail.pending_permissions` en `session-detail.ts` con botones **Allow once** y **Reject** cuando una sesión lanzada desde el panel quede esperando aprobación.
  - Conectar la acción al backend (vía helper app-only `opencode_manage_session`) para que ninguna sesión lanzada con `wait: false` quede colgada silenciosamente.
- [x] **[P0] Derivar modo `readonly` desde `SessionInfo.permissions`**
  - Dejar de depender exclusivamente del `Map` en memoria `this.sessionModes` en `src/opencode-client.ts`.
  - Inspeccionar `session.permissions` al retomar una sesión tras reinicio del servidor MCP para preservar `readonly` incluso si `OPENCODE_PERMISSION_MODE=auto`.
- [x] **[P0] Evitar reintento no idempotente de `session.prompt` en `withClient()`**
  - Aislar la llamada `client.session.prompt(...)` en `src/opencode-client.ts` para que un error de red posterior al encolado (p. ej. al leer el snapshot final) **nunca** vuelva a enviar el prompt duplicado a OpenCode.
- [x] **[P0] Redactar secretos en `formatCompactDiff` y `summarizeSession`**
  - Pasar `secrets` a `formatCompactDiff` en `src/formatters.ts` y aplicar `redactSecrets` sobre `item.patch`.
  - En `summarizeSession` (`src/opencode/handoff.ts`), redactar secretos tanto en la salida de `client.session.generate` como en el fallback de `formatCompactMessages(..., { secrets })`.
- [x] **[P0] Corregir clases CSS rotas de badges de background jobs en UI**
  - Cambiar `"pill running"` / `"pill-dot"` por `"pill pill-running"` / `"status-dot"` en `session-detail.ts` para restaurar el color y el pulso animado.
- [x] **[P0] Endurecer `PreferencesStore` (`mtimeMs`, cola de escritura, IDE vs CLI)**
  - Comprobar `stat(filePath).mtimeMs` antes de devolver `this.cached` en `src/preferences.ts` para reflejar cambios hechos por otra instancia.
  - Serializar escrituras con una cola interna y archivo temporal único (`preferences.json.tmp.${process.pid}.${randomUUID()}`).
  - Documentar (y evaluar ruta XDG compartida opcional) cómo interactúa `${PLUGIN_DATA}` entre Antigravity IDE y `agy` CLI.

### P1 — Funcionales y Condiciones de Carrera

- [x] **[P1] Actualización DOM no destructiva durante el polling de detalle**
  - Evitar `root.replaceChildren()` en cada tick de `2.5s` en `session-detail.ts`.
  - Actualizar solo las regiones dinámicas (header/estado, badges de jobs, lista de mensajes, diffs sin cerrar `<details>` abiertos) preservando el foco y el borrador del `textarea` y los `<select>`.
- [x] **[P1] Corregir filtro de workspace al refrescar + búsqueda debounced en servidor**
  - Mantener un catálogo estable de workspaces conocidos independiente del filtro activo (`workspaceFilter`).
  - Añadir debounce (~300ms) al input de búsqueda para consultar al servidor sin perder foco y recargar al limpiar el campo.
- [x] **[P1] Respetar `bgHandoffGraceMs` en eventos SSE `session.idle` / `session.execution.succeeded`**
  - En `src/opencode/waiter.ts`, cuando `sawBackgroundJobs` fue `true` y los jobs acaban de terminar, respetar la ventana de gracia antes de marcar `settled = true` desde SSE (igual que en el fallback de polling).
- [x] **[P1] Resolver `permission.asked` y `form.created` de subagentes hijos**
  - Escuchar eventos SSE y consultar `permission.list` también para `child_session_id` activos del turno, heredando la política de seguridad de la sesión padre.
- [x] **[P1] Corregir orden de `boot()` en UI**
  - Ejecutar primero `refreshSessions()` para resolver el workspace real del usuario antes de llamar a `loadModels(true)`, evitando que `loadModels` use `process.cwd()` del servidor MCP y contamine el selector de workspaces.
- [x] **[P1] Seguridad de fechas y estado real del daemon en el topbar**
  - Usar `toIsoTimestamp(sessionInfo.time.updated)` en `getSessionStatus` (`src/opencode-client.ts`) para evitar `RangeError` con timestamps inválidos.
  - Reflejar el estado real de conexión al daemon en `.brand-dot` (verde/rojo) en lugar de un verde fijo.
- [x] **[P2] Mensaje claro si un `default_model` guardado viola `OPENCODE_ALLOWED_MODELS` / `OPENCODE_BLOCKED_MODELS`**
  - Indicar explícitamente en el error que el modelo proviene de `preferences.json` (Bridge Defaults) y ofrecer fallback limpio o guía para resetearlo.

---

## Fase 2 — Ergonomía & Visibilidad "Product-Grade"

> **Meta:** Convertir el panel en un centro de control diario rápido, informativo y sin fricción, manteniendo las **7 tools del LLM intactas**.

- [x] **Indicador de salud del daemon en el topbar**
  - Mostrar estado (`Connected v2.x` / `Disconnected`) y botón **Reconnect** para forzar redescubrimiento tras reiniciar OpenCode Desktop o `opencode service start`.
- [x] **Paginación real, archivados y catálogo completo de repositorios**
  - Exponer `cursor` + `next_cursor` e `include_archived` en `listSessions` (con botón **"Load more…"** en la UI para superar el límite de 40 sesiones).
  - Poblar el selector de workspaces desde `client.project.list()` para no perder repositorios sin sesiones recientes.
- [x] **Visibilidad de coste, tokens y ventana de contexto**
  - Extraer `SessionInfo.cost` (USD) y `SessionInfo.tokens` (`input`, `output`, `reasoning`, `cache.read/write`) en `formatSessionSummary` y `getSessionStatus`.
  - Mostrar badge de coste/tokens y barra visual de ocupación de contexto en tarjetas y cabecera de detalle.
- [x] **Nueva tool app-only (`visibility: ["app"]`): `opencode_manage_session`**
  - Consolidar en una única tool con acciones discriminadas:
    - `rename` (`client.session.update({ title })`)
    - `archive` / `unarchive` (`client.session.update({ archived })`)
    - `delete` (`client.session.remove` con confirmación en UI)
    - `reply_permission` (`client.permission.reply` con `once` | `reject`)
    - `reconnect` (redescubrimiento forzado del daemon)
- [x] **Compositor y visor de nivel Pro**
  - Atajo `Cmd/Ctrl+Enter` para enviar en compositores de detalle y nueva sesión.
  - Renderizado seguro de diffs con resaltado `+` (verde), `-` (rojo) y `@@` (info) creando `<span>` con `textContent` (cero `innerHTML`).
  - Botones de copiar con feedback (`session_id`, texto de respuesta del asistente).
  - Mostrar `m.error` en mensajes fallidos en `session-detail.ts`.
  - Input/modal compacto opcional de `focus` al lanzar **AI Summary → Chat** (aprovechando el parámetro `focus` ya soportado por `opencode_summarize_session`).

---

## Fase 3 — Features "PRO" de Orquestación Avanzada

> **Meta:** Flujos diferenciales de ingeniería entre Antigravity y OpenCode.

- [x] **"Fork from here" por mensaje + Revert seguro**
  - Botón en cada mensaje del historial para bifurcar exactamente antes de ese turno (`before_message_id` ya soportado por `opencode_fork_session`).
  - Acción app-only de `revert` (`client.session.revert`) para deshacer cambios de archivo de un experimento fallido.
- [x] **Inspector de subagentes en vivo**
  - Panel expandible dentro de `session-detail.ts` para ver `current_activity` en tiempo real, tiempo transcurrido, abrir la sesión hija en modo lectura o abortar un subagente concreto.
- [x] **Quick Prompt Presets**
  - Chips de 1 clic en el compositor (_Review uncommitted diff_, _Run tests & report_, _Architecture plan — readonly_).
  - Soporte para guardar/editar presets propios en `preferences.json`.
- [x] **Optimización de `SKILL.md` v2 y sincronización IDE ↔ `agy` CLI**
  - Documentar en `plugin/skills/opencode/SKILL.md` el uso de `include_diff: false` en revisiones/preguntas (ahorro de contexto), uso de `search` en `opencode_list_sessions` y manejo claro de `denied_permissions`.
  - Evaluar soporte opcional de ruta XDG compartida para `preferences.json` entre Antigravity IDE y `agy` CLI (`OPENCODE_BRIDGE_DATA_DIR` priorizado sobre `--data-dir=${PLUGIN_DATA}`).

---

## Fase 4 — Calidad, Cobertura UI, Resiliencia E2E y Release `v0.2.0`

> **Meta:** Blindar el arranque en frío, ampliar la cobertura E2E y de UI (`happy-dom`), modularizar `ui/api.ts` y cerrar la release `v0.2.0`.

- [x] **4.1 — Hardening de arranque en frío & E2E ampliado (Fases 1–3)**
  - Añadir reintento corto (`modelListRetryDelayMs`) en `OpenCodeBridgeService.listModels()` cuando `client.model.list()` devuelve `[]` en arranque en frío.
  - Añadir test unitario de reintento en `tests/unit/opencode-client.test.ts`.
  - Ampliar `tests/e2e/opencode-live.test.ts` con cobertura en vivo de `renameSession`, `archiveSession`, `include_archived`, paginación con `cursor`, `forkSession` con `before_message_id`, `summarizeSession` no mutante y `deleteSession`.
- [x] **4.2 — Modularizar `ui/api.ts` en `ui/api/{client,models,sessions}.ts`**
  - Dividir `ui/api.ts` en módulos cohesivos manteniendo el barrel `ui/api.ts` para compatibilidad total.
- [x] **4.3 — Suite de tests unitarios para `ui/` (`happy-dom`)**
  - Configurar `happy-dom`, `tsconfig.json`, `tsconfig.ui.json`, `eslint.config.mjs` y `package.json`.
  - Crear `tests/ui/dom-and-state.test.ts` y `tests/ui/components-and-detail.test.ts` cubriendo `dom.ts`, `state.ts`, `model-selector.ts`, `prompt-presets.ts`, `subagent-inspector.ts` y patching DOM no destructivo en `session-detail.ts`.
- [x] **4.4 — Documentación, `CHANGELOG.md` y Release `v0.2.0`**
  - Subir versión a `0.2.0` en `package.json`, `plugin/plugin.json`, `src/server.ts` y `ui/api/client.ts`.
  - Crear `CHANGELOG.md` (`v0.1.0` y `v0.2.0`) y actualizar `README.md` y `AGENTS.md` (3 tools app-only, capacidades Fases 1–4 y estructura modular).

---

## Ritual de Verificación por Iteración

Al cerrar cada bloque o fase:

1. [ ] Añadir/actualizar tests unitarios en `tests/unit/` para cada módulo nuevo o refactorizado.
2. [ ] Ejecutar la suite completa:
   ```bash
   npm run check   # typecheck (Node + UI) + eslint + unit tests + build + agy plugin validate --strict
   ```
3. [ ] Reinstalar localmente y probar en Antigravity:
   ```bash
   agy plugin install ./dist/plugin
   ```
   _(Refrescar `opencode-bridge_opencode-bridge` en **MCP Servers** y reabrir el panel **OpenCode**)._
4. [ ] Commit atómico en `main` (al hacer `git push`, cambiar a `gh auth switch --user karkori` y restaurar `mbourarach` inmediatamente después).
