# Roadmap 005 â€” Arquitectura AsÃ­ncrona No Bloqueante Orientada a Eventos (`SessionSupervisor` + `watch` + `PreInvocation`)

> **RelaciÃ³n con Roadmap 004:** [`004-v0.5.0-hardening-navigation-and-orchestration.md`](./004-v0.5.0-hardening-navigation-and-orchestration.md) sigue **en progreso** (Fases 7â€“8 completadas en `v0.4.0`/`v0.5.0`; **Fases 9, 10 y 11 pendientes**). Este documento **no sustituye** a `004`: concreta y eleva el refactor de `waiter.ts` previsto en la **Fase 9.1** para eliminar los bloqueos de `wait_ms` en Antigravity sin sobreingenierÃ­a y manteniendo intactos los **8 invariantes de `AGENTS.md`** (superficie fija de **7 tools visibles para el LLM**).

---

## 1. Problema y Realidad TÃ©cnica Verificada

Hoy, cuando Antigravity delega una tarea larga a OpenCode mediante `opencode_prompt` o `opencode_session_status({ wait_ms })`, la llamada MCP sobre `stdio` mantiene bloqueado el turno del agente hasta que OpenCode termina (o expira el tope de `540s` / `600s` de `mcp_config.json`). Durante ese tiempo el usuario no puede conversar con Antigravity.

### Restricciones reales comprobadas en plataforma (Antigravity + MCP v2.4 + OpenCode 2.x)

- **MCP v2 sobre `stdio` (`@modelcontextprotocol/server@2.4.0`):** no existe runtime de MCP Tasks (`tasks/*`), y una vez cerrada una llamada `tools/call` el servidor MCP no tiene ninguna primitiva para iniciar un turno en un modelo inactivo (`notifications/progress` solo aplica durante una llamada abierta).
- **`ConversationService` local de Antigravity:** soporta `CreateConversation`/`List`/`Get`/`Update`/`Delete`, pero **no** expone `AppendMessage` sobre una conversaciÃ³n ya abierta.
- **Panel MCP App (`app.sendMessage`):** sÃ­ puede enviar un mensaje a la conversaciÃ³n propietaria, pero solo mientras la pestaÃ±a del panel estÃ© abierta (al cerrarla el iframe muere).
- **Primitivas nativas que SÃ funcionan HOY de forma reactiva:**
  1. **Background Tasks de Antigravity (`run_command` con `WaitMsBeforeAsync: 500`):** devuelven control al chat en 0,5 s y **despiertan automÃ¡ticamente la conversaciÃ³n principal (`MESSAGE_PRIORITY_HIGH`)** en el milisegundo en que el proceso termina, con **0 tokens** consumidos en espera y **sin tope de 600 s**.
  2. **Hooks de plugin (`plugin/hooks.json` â†’ `PreInvocation`):** corren en ~5 ms antes de cada turno del usuario y pueden inyectar un `systemMessage` con el estado vivo de las sesiones activas.
  3. **SSE multiplexado de `@opencode/client` 2.x:** `client.event.subscribe()` ya multiplexa una sola conexiÃ³n SSE y `session.log({ sessionID, after, follow })` ofrece cursor durable para reconexiÃ³n y replay sin polling.

---

## 2. Principios y LÃ­mites Anti-SobreingenierÃ­a

### Arquitectura limpia en 4 piezas con responsabilidad Ãºnica

```text
OpenCode 2.x Daemon (SSE: session.execution.*, tool.*, job.updated, usage.updated)
        â”‚
        â–¼ (1 stream SSE compartido + replay durable vÃ­a session.log)
â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
â”‚ 1. SessionSupervisor + Motor de Hitos Tier-1 ($0 LLM)                   â”‚
â”‚    â€¢ MÃ¡quina de estados explÃ­cita (reemplaza heurÃ­sticas de waiter.ts)  â”‚
â”‚    â€¢ Resuelve permisos/forms headless en tiempo real                    â”‚
â”‚    â€¢ Traduce eventos SSE a hitos deterministas de 1 lÃ­nea ($0)          â”‚
â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¬â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”¬â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
                    â”‚                                 â”‚
      â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â–¼â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”     â”Œâ”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â–¼â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”
      â”‚ 2. `server.mjs watch`     â”‚     â”‚ 3. `live-status.json` + Hook    â”‚
      â”‚ (Ãºnico canal de despertar)â”‚     â”‚    `PreInvocation` (pasivo)     â”‚
      â”‚                           â”‚     â”‚                                 â”‚
      â”‚ â€¢ Subcomando CLI antes de â”‚     â”‚ â€¢ Snapshot atÃ³mico redactado    â”‚
      â”‚   `serveStdio()`          â”‚     â”‚   del estado actual por sesiÃ³n  â”‚
      â”‚ â€¢ Corre en background taskâ”‚     â”‚ â€¢ Hook (~5 ms) inyecta progreso â”‚
      â”‚   (chat 100% libre)       â”‚     â”‚   solo cuando el usuario habla  â”‚
      â”‚ â€¢ Imprime hitos al log y  â”‚     â”‚                                 â”‚
      â”‚   sale al terminar â†’      â”‚     â”‚ 4. Panel UI (solo visual)       â”‚
      â”‚   Antigravity despierta   â”‚     â”‚ â€¢ Muestra progreso y permisos   â”‚
      â”‚   con el resumen final    â”‚     â”‚   sin competir por despertar    â”‚
      â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜     â””â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”˜
```

### QuÃ© **NO** vamos a construir (descartado por sobreingenierÃ­a)

- **No** sumarizador periÃ³dico con otro LLM (`generate.text` cada N minutos): los hitos deterministas Tier-1 desde SSE son gratis (\$0), instantÃ¡neos y exactos. El resumen con IA queda reservado al handoff bajo demanda (`opencode_summarize_session`).
- **No** mÃºltiples canales compitiendo por despertar al chat (`watch` + subagente `flash_lite` + `app.sendMessage` automÃ¡tico) ni journals append-only con tablas de acks/deduplicaciÃ³n distribuida.
- **No** implementaciÃ³n manual de MCP Tasks (`tasks/*`).
- **No** nuevas tools model-visible: la superficie LLM sigue fijada estrictamente en **7 tools**.

---

## 3. Plan de ImplementaciÃ³n por Entregables

> **IntegraciÃ³n recomendada con Roadmap 004:** ejecutar los hitos **E1â€“E4** en coordinaciÃ³n directa con la **Fase 9.1** de `004` (para refactorizar `waiter.ts` una sola vez hacia `SessionSupervisor`) y dejar documentado el flujo en `SKILL.md` v3 junto a la **Fase 10**.

### E1 â€” `SessionSupervisor` y Motor de Hitos Determinista (`src/opencode/supervisor.ts`, `src/opencode/milestones.ts`)

- [x] **MÃ¡quina de estados explÃ­cita:** extraer la lÃ³gica SSE/permisos/forms/subagentes de `src/opencode/waiter.ts` a un `SessionSupervisor` con estados `connecting â†’ watching â†’ handoff_grace â†’ settled` y un Ãºnico punto `settleOnce` (eliminando la carrera SSE vs poll detectada en la auditorÃ­a).
- [x] **SSE compartido + reconexiÃ³n durable:** usar una Ãºnica suscripciÃ³n `client.event.subscribe()` con watchdog por `onActivity`, backoff con jitter (250 ms â†’ 8 s) y backfill con `session.log({ sessionID, after: lastSeq, follow: true })` tras cortes de red o reinicio del daemon.
- [x] **Usar `session.execution.succeeded | failed | interrupted` como verdad terminal** (complementada con `session.inbox.list` y `experimental.job.updated` para no cerrar prematuramente con subagentes activos).
- [x] **Motor de hitos Tier-1 (\$0):** traducir eventos (`session.tool.input.started`/`called`/`progress`, `experimental.job.updated`, `session.usage.updated`) a fases (`planning â†’ editing â†’ testing â†’ verifying`) y lÃ­neas compactas redactadas (ej. `"Step 4 Â· editÃ³ src/security.ts Â· vitest Â· 1m20s Â· $0.02"`), aplicando throttling por cambio de fase o cooldown de 45 s. Nunca bufferizar deltas de texto/razonamiento (`O(1)` por evento).
- [x] Mantener `enqueueAndWaitForPrompt` y `waitUntilSessionSettles` como fachadas delgadas sobre `SessionSupervisor` (100% retrocompatible para flujos sÃ­ncronos).

### E2 â€” Subcomando CLI `watch` No Bloqueante (`src/watch.ts`, `src/index.ts`)

- [x] **RamificaciÃ³n antes de `serveStdio()` en `src/index.ts`:** aÃ±adir `node dist/server.mjs watch <ses_id...> [--data-dir=...] [--cwd=...] [--permission-mode=...] [--json]` sin contaminar nunca el modo MCP `stdio` (invariante #1).
- [x] **Comportamiento del proceso `watch`:**
  - Reutiliza `loadConfig`, `discoverOpenCodeEndpoint`, `SecretRegistry` y `SessionSupervisor`.
  - Escribe hitos compactos de 1 lÃ­nea en tiempo real (visibles en el panel _Background Tasks_ de Antigravity) con redacciÃ³n estricta de secretos.
  - Resuelve permisos y formularios headless (`safe`/`readonly`) durante la espera sin polling de 3 s.
  - Al llegar al evento terminal (`succeeded` / `failed` / `interrupted`), imprime el resumen estructurado final (modelo, respuesta acotada, archivos modificados/diff compacto, coste, permisos denegados) en `stdout` y sale inmediatamente (`exit 0` en Ã©xito, cÃ³digo no-cero en fallo) para disparar el despertar reactivo de Antigravity.
  - Soporta 1 sesiÃ³n o mÃºltiples `ses_...` en paralelo (con opciÃ³n `--any` o `--all`).
- [x] **VerificaciÃ³n de portabilidad:** manejo limpio de seÃ±ales (`SIGINT`/`SIGTERM`) y salida ordenada en Windows, macOS y Linux.

### E3 â€” Estado Vivo (`live-status.json`) + Hook Ligero `PreInvocation` (`src/live-status.ts`, `plugin/hooks.json`, `scripts/build-plugin.mjs`)

- [x] **Snapshot atÃ³mico `live-status.json` en `${PLUGIN_DATA}`:**
  - Actualizado atÃ³micamente (misma estrategia `renameWithRetry` de `preferences.ts`) por `SessionSupervisor` / `watch` en cada transiciÃ³n de fase o finalizaciÃ³n.
  - Esquema mÃ­nimo y 100% redactado: `{ schema_version: 1, sessions: { [ses_id]: { title, status, phase, latest_milestone, updated_at, cost_usd?, completed_at? } } }`, con limpieza automÃ¡tica de entradas viejas (TTL 30 min) y tope de tamaÃ±o.
- [x] **Hook `PreInvocation` (`plugin/hooks.json` + script compilado en `dist/plugin/`):**
  - EjecuciÃ³n en <10 ms sin levantar clientes HTTP ni llamar al daemon: solo lee `${PLUGIN_DATA}/live-status.json`.
  - Si hay sesiones activas (o completadas en los Ãºltimos minutos aÃºn no reportadas), inyecta un `systemMessage` conciso de 1â€“3 lÃ­neas con el Ãºltimo hito de cada sesiÃ³n; si no hay nada activo, devuelve `{}` al instante.
  - Empaquetar `hooks.json` y el script hook en `scripts/build-plugin.mjs` validado con `agy plugin validate ./dist/plugin --strict`.

### E4 â€” `SKILL.md` v3, IntegraciÃ³n UI y Tests (`plugin/skills/opencode/SKILL.md`, `ui/`, `tests/`)

- [x] **Actualizar `SKILL.md`:** documentar claramente cuÃ¡ndo usar cada modo:
  - Tareas cortas (<1 min): `opencode_prompt` normal (`wait: true`).
  - Tareas largas o paralelas: `opencode_prompt({ wait: false })` + lanzar `node "${PLUGIN_ROOT}/dist/server.mjs" watch <ses_id>` en background (`WaitMsBeforeAsync: 500`) y liberar el turno para que el usuario siga chateando mientras espera el despertar automÃ¡tico.
  - Fallback cuando el entorno restrinja shell: `opencode_session_status({ wait_ms })` (comportamiento actual preservado).
- [x] **UI como capa visual limpia:** exponer la fase/Ãºltimo hito en el estado de sesiÃ³n del panel UI sin introducir auto-`sendMessage` competidor.
- [x] **Tests completos:**
  - Unitarios para `SessionSupervisor` (reconnection + `session.log` backfill, `settleOnce`, permisos en `wait: false`, hitos Tier-1 y redacciÃ³n).
  - Tests de proceso real para `dist/server.mjs watch` (Ã©xito, fallo, redacciÃ³n, mÃºltiples sesiones, cierre limpio en Windows/Unix).
  - Tests unitarios para `live-status.ts` y el hook `PreInvocation` (contrato stdin/stdout JSON, vacÃ­o cuando no hay sesiones activas, TTL y redacciÃ³n).
  - Mantener `npm run check` (con `agy plugin validate ./dist/plugin --strict`) y `npm run test:e2e` en verde.

---

## 4. Orden Sugerido Respecto al Backlog Pendiente de Roadmap 004

Para no dejar a medias el trabajo pendiente de [`004`](./004-v0.5.0-hardening-navigation-and-orchestration.md):

1. **Fase 9 de `004` + `005` (E1â€“E4):** fusionar la refactorizaciÃ³n de `waiter.ts` (`004` Â§9.1) directamente con `SessionSupervisor` + `watch` + `PreInvocation` (`005`), completando a la vez el resto de la Fase 9 (descomposiciÃ³n de `opencode-client.ts`/`formatters.ts`, `defineBridgeTool`, accesibilidad WCAG AA y rendimiento UI).
2. **Fase 10 de `004` (`v0.6.0`):** `delivery: "steer" | "queue"`, idempotencia con `SessionPromptInput.id`, Git worktrees aislados, guardrails `max_cost_usd` y mejoras de flujo (`F2`, `F3`, `F5`, `F7`, `F8`).
3. **Fase 11 de `004` (`v0.7.0 â†’ v1.0.0`):** layout de 2 columnas, Command Palette (`Ctrl/Cmd+K`), Diff Review Drawer, `doctor --json` y madurez de plataforma.
