# Roadmap 005 — Arquitectura Asíncrona No Bloqueante Orientada a Eventos (`SessionSupervisor` + `watch` + `PreInvocation`)

> **Relación con Roadmap 004:** [`004-v0.5.0-hardening-navigation-and-orchestration.md`](./004-v0.5.0-hardening-navigation-and-orchestration.md) sigue **en progreso** (Fases 7–8 completadas en `v0.4.0`/`v0.5.0`; **Fases 9, 10 y 11 pendientes**). Este documento **no sustituye** a `004`: concreta y eleva el refactor de `waiter.ts` previsto en la **Fase 9.1** para eliminar los bloqueos de `wait_ms` en Antigravity sin sobreingeniería y manteniendo intactos los **8 invariantes de `AGENTS.md`** (superficie fija de **7 tools visibles para el LLM**).

---

## 1. Problema y Realidad Técnica Verificada

Hoy, cuando Antigravity delega una tarea larga a OpenCode mediante `opencode_prompt` o `opencode_session_status({ wait_ms })`, la llamada MCP sobre `stdio` mantiene bloqueado el turno del agente hasta que OpenCode termina (o expira el tope de `540s` / `600s` de `mcp_config.json`). Durante ese tiempo el usuario no puede conversar con Antigravity.

### Restricciones reales comprobadas en plataforma (Antigravity + MCP v2.4 + OpenCode 2.x)

- **MCP v2 sobre `stdio` (`@modelcontextprotocol/server@2.4.0`):** no existe runtime de MCP Tasks (`tasks/*`), y una vez cerrada una llamada `tools/call` el servidor MCP no tiene ninguna primitiva para iniciar un turno en un modelo inactivo (`notifications/progress` solo aplica durante una llamada abierta).
- **`ConversationService` local de Antigravity:** soporta `CreateConversation`/`List`/`Get`/`Update`/`Delete`, pero **no** expone `AppendMessage` sobre una conversación ya abierta.
- **Panel MCP App (`app.sendMessage`):** sí puede enviar un mensaje a la conversación propietaria, pero solo mientras la pestaña del panel esté abierta (al cerrarla el iframe muere).
- **Primitivas nativas que SÍ funcionan HOY de forma reactiva:**
  1. **Background Tasks de Antigravity (`run_command` con `WaitMsBeforeAsync: 500`):** devuelven control al chat en 0,5 s y **despiertan automáticamente la conversación principal (`MESSAGE_PRIORITY_HIGH`)** en el milisegundo en que el proceso termina, con **0 tokens** consumidos en espera y **sin tope de 600 s**.
  2. **Hooks de plugin (`plugin/hooks.json` → `PreInvocation`):** corren en ~5 ms antes de cada turno del usuario y pueden inyectar un `systemMessage` con el estado vivo de las sesiones activas.
  3. **SSE multiplexado de `@opencode/client` 2.x:** `client.event.subscribe()` ya multiplexa una sola conexión SSE y `session.log({ sessionID, after, follow })` ofrece cursor durable para reconexión y replay sin polling.

---

## 2. Principios y Límites Anti-Sobreingeniería

### Arquitectura limpia en 4 piezas con responsabilidad única

```text
OpenCode 2.x Daemon (SSE: session.execution.*, tool.*, job.updated, usage.updated)
        â”‚
        â–¼ (1 stream SSE compartido + replay durable vía session.log)
â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
â”‚ 1. SessionSupervisor + Motor de Hitos Tier-1 ($0 LLM)                   â”‚
â”‚    • Máquina de estados explícita (reemplaza heurísticas de waiter.ts)  â”‚
â”‚    • Resuelve permisos/forms headless en tiempo real                    â”‚
â”‚    • Traduce eventos SSE a hitos deterministas de 1 línea ($0)          â”‚
â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¬â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¬â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
                    â”‚                                 â”‚
      â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â–¼â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”     â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â–¼â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
      â”‚ 2. `server.mjs watch`     â”‚     â”‚ 3. `live-status.json` + Hook    â”‚
      â”‚ (único canal de despertar)â”‚     â”‚    `PreInvocation` (pasivo)     â”‚
      â”‚                           â”‚     â”‚                                 â”‚
      â”‚ • Subcomando CLI antes de â”‚     â”‚ • Snapshot atómico redactado    â”‚
      â”‚   `serveStdio()`          â”‚     â”‚   del estado actual por sesión  â”‚
      â”‚ • Corre en background taskâ”‚     â”‚ • Hook (~5 ms) inyecta progreso â”‚
      â”‚   (chat 100% libre)       â”‚     â”‚   solo cuando el usuario habla  â”‚
      â”‚ • Imprime hitos al log y  â”‚     â”‚                                 â”‚
      â”‚   sale al terminar →      â”‚     â”‚ 4. Panel UI (solo visual)       â”‚
      â”‚   Antigravity despierta   â”‚     â”‚ • Muestra progreso y permisos   â”‚
      â”‚   con el resumen final    â”‚     â”‚   sin competir por despertar    â”‚
      â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜     â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
```

### Qué **NO** vamos a construir (descartado por sobreingeniería)

- **No** sumarizador periódico con otro LLM (`generate.text` cada N minutos): los hitos deterministas Tier-1 desde SSE son gratis (\$0), instantáneos y exactos. El resumen con IA queda reservado al handoff bajo demanda (`opencode_summarize_session`).
- **No** múltiples canales compitiendo por despertar al chat (`watch` + subagente `flash_lite` + `app.sendMessage` automático) ni journals append-only con tablas de acks/deduplicación distribuida.
- **No** implementación manual de MCP Tasks (`tasks/*`).
- **No** nuevas tools model-visible: la superficie LLM sigue fijada estrictamente en **7 tools**.

---

## 3. Plan de Implementación por Entregables

> **Integración recomendada con Roadmap 004:** ejecutar los hitos **E1–E4** en coordinación directa con la **Fase 9.1** de `004` (para refactorizar `waiter.ts` una sola vez hacia `SessionSupervisor`) y dejar documentado el flujo en `SKILL.md` v3 junto a la **Fase 10**.

### E1 — `SessionSupervisor` y Motor de Hitos Determinista (`src/opencode/supervisor.ts`, `src/opencode/milestones.ts`)

- [x] **Máquina de estados explícita:** extraer la lógica SSE/permisos/forms/subagentes de `src/opencode/waiter.ts` a un `SessionSupervisor` con estados `connecting → watching → handoff_grace → settled` y un único punto `settleOnce` (eliminando la carrera SSE vs poll detectada en la auditoría).
- [x] **SSE compartido + reconexión durable:** usar una única suscripción `client.event.subscribe()` con watchdog por `onActivity`, backoff con jitter (250 ms → 8 s) y backfill con `session.log({ sessionID, after: lastSeq, follow: true })` tras cortes de red o reinicio del daemon.
- [x] **Usar `session.execution.succeeded | failed | interrupted` como verdad terminal** (complementada con `session.inbox.list` y `experimental.job.updated` para no cerrar prematuramente con subagentes activos).
- [x] **Motor de hitos Tier-1 (\$0):** traducir eventos (`session.tool.input.started`/`called`/`progress`, `experimental.job.updated`, `session.usage.updated`) a fases (`planning → editing → testing → verifying`) y líneas compactas redactadas (ej. `"Step 4 · editó src/security.ts · vitest · 1m20s · $0.02"`), aplicando throttling por cambio de fase o cooldown de 45 s. Nunca bufferizar deltas de texto/razonamiento (`O(1)` por evento).
- [x] Mantener `enqueueAndWaitForPrompt` y `waitUntilSessionSettles` como fachadas delgadas sobre `SessionSupervisor` (100% retrocompatible para flujos síncronos).

### E2 — Subcomando CLI `watch` No Bloqueante (`src/watch.ts`, `src/index.ts`)

- [x] **Ramificación antes de `serveStdio()` en `src/index.ts`:** añadir `node dist/server.mjs watch <ses_id...> [--data-dir=...] [--cwd=...] [--permission-mode=...] [--json]` sin contaminar nunca el modo MCP `stdio` (invariante #1).
- [x] **Comportamiento del proceso `watch`:**
  - Reutiliza `loadConfig`, `discoverOpenCodeEndpoint`, `SecretRegistry` y `SessionSupervisor`.
  - Escribe hitos compactos de 1 línea en tiempo real (visibles en el panel _Background Tasks_ de Antigravity) con redacción estricta de secretos.
  - Resuelve permisos y formularios headless (`safe`/`readonly`) durante la espera sin polling de 3 s.
  - Al llegar al evento terminal (`succeeded` / `failed` / `interrupted`), imprime el resumen estructurado final (modelo, respuesta acotada, archivos modificados/diff compacto, coste, permisos denegados) en `stdout` y sale inmediatamente (`exit 0` en éxito, código no-cero en fallo) para disparar el despertar reactivo de Antigravity.
  - Soporta 1 sesión o múltiples `ses_...` en paralelo (con opción `--any` o `--all`).
- [x] **Verificación de portabilidad:** manejo limpio de señales (`SIGINT`/`SIGTERM`) y salida ordenada en Windows, macOS y Linux.

### E3 — Estado Vivo (`live-status.json`) + Hook Ligero `PreInvocation` (`src/live-status.ts`, `plugin/hooks.json`, `scripts/build-plugin.mjs`)

- [x] **Snapshot atómico `live-status.json` en `${PLUGIN_DATA}`:**
  - Actualizado atómicamente (misma estrategia `renameWithRetry` de `preferences.ts`) por `SessionSupervisor` / `watch` en cada transición de fase o finalización.
  - Esquema mínimo y 100% redactado: `{ schema_version: 1, sessions: { [ses_id]: { title, status, phase, latest_milestone, updated_at, cost_usd?, completed_at? } } }`, con limpieza automática de entradas viejas (TTL 30 min) y tope de tamaño.
- [x] **Hook `PreInvocation` (`plugin/hooks.json` + script compilado en `dist/plugin/`):**
  - Ejecución en <10 ms sin levantar clientes HTTP ni llamar al daemon: solo lee `${PLUGIN_DATA}/live-status.json`.
  - Si hay sesiones activas (o completadas en los últimos minutos aún no reportadas), inyecta un `systemMessage` conciso de 1–3 líneas con el último hito de cada sesión; si no hay nada activo, devuelve `{}` al instante.
  - Empaquetar `hooks.json` y el script hook en `scripts/build-plugin.mjs` validado con `agy plugin validate ./dist/plugin --strict`.

### E4 — `SKILL.md` v3, Integración UI y Tests (`plugin/skills/opencode/SKILL.md`, `ui/`, `tests/`)

- [x] **Actualizar `SKILL.md`:** documentar claramente cuándo usar cada modo:
  - Tareas cortas (<1 min): `opencode_prompt` normal (`wait: true`).
  - Tareas largas o paralelas: `opencode_prompt({ wait: false })` + lanzar `node "${PLUGIN_ROOT}/dist/server.mjs" watch <ses_id>` en background (`WaitMsBeforeAsync: 500`) y liberar el turno para que el usuario siga chateando mientras espera el despertar automático.
  - Fallback cuando el entorno restrinja shell: `opencode_session_status({ wait_ms })` (comportamiento actual preservado).
- [x] **UI como capa visual limpia:** exponer la fase/último hito en el estado de sesión del panel UI sin introducir auto-`sendMessage` competidor.
- [x] **Tests completos:**
  - Unitarios para `SessionSupervisor` (reconnection + `session.log` backfill, `settleOnce`, permisos en `wait: false`, hitos Tier-1 y redacción).
  - Tests de proceso real para `dist/server.mjs watch` (éxito, fallo, redacción, múltiples sesiones, cierre limpio en Windows/Unix).
  - Tests unitarios para `live-status.ts` y el hook `PreInvocation` (contrato stdin/stdout JSON, vacío cuando no hay sesiones activas, TTL y redacción).
  - Mantener `npm run check` (con `agy plugin validate ./dist/plugin --strict`) y `npm run test:e2e` en verde.

---

## 4. Orden Sugerido Respecto al Backlog Pendiente de Roadmap 004

Para no dejar a medias el trabajo pendiente de [`004`](./004-v0.5.0-hardening-navigation-and-orchestration.md):

1. **Fase 9 de `004` + `005` (E1–E4):** fusionar la refactorización de `waiter.ts` (`004` §9.1) directamente con `SessionSupervisor` + `watch` + `PreInvocation` (`005`), completando a la vez el resto de la Fase 9 (descomposición de `opencode-client.ts`/`formatters.ts`, `defineBridgeTool`, accesibilidad WCAG AA y rendimiento UI).
2. **Fase 10 de `004` (`v0.6.0`):** `delivery: "steer" | "queue"`, idempotencia con `SessionPromptInput.id`, Git worktrees aislados, guardrails `max_cost_usd` y mejoras de flujo (`F2`, `F3`, `F5`, `F7`, `F8`).
3. **Fase 11 de `004` (`v0.7.0 → v1.0.0`):** layout de 2 columnas, Command Palette (`Ctrl/Cmd+K`), Diff Review Drawer, `doctor --json` y madurez de plataforma.
