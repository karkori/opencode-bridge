# GitNexus + OpenCode (Windows)

Guía de instalación reproducible. Objetivo: GitNexus global para OpenCode, extensión FTS y búsqueda vectorial funcionando, y `gitnexus status` en `up-to-date`.

Aplica a Windows x64. En macOS/Linux no se necesitan las DLLs de OpenSSL ni el wrapper `.cmd`; usa los mismos comandos con `npx` sin `.cmd`.

## Versiones que funcionan

| Componente       | Versión                                         |
| ---------------- | ----------------------------------------------- |
| GitNexus         | `1.6.13-rc.260`                                 |
| LadybugDB (core) | `0.22.0`                                        |
| Node.js          | `>=22.18.0` o `>=24.11.0`                       |
| Extensiones      | `fts` / `vector` para `0.22.0/win_amd64`        |
| OpenSSL          | 3.x (`libssl-3-x64.dll`, `libcrypto-3-x64.dll`) |

No usar GitNexus `1.6.12` en Windows: usa LadybugDB `0.18.3`, busca extensiones `0.18.1` y el CDN ya no publica ninguna versión `0.18.x` (solo `0.19.0+`). El resultado es `404` al instalar `fts` y `vector`.

## Checklist para agentes

1. Verificar Node.
2. Instalar GitNexus RC global.
3. Copiar DLLs de OpenSSL 3.
4. Añadir la carpeta de OpenSSL al `PATH` de usuario.
5. Configurar el MCP de OpenCode con un wrapper que anteponga ese `PATH`.
6. Asegurar que el repo sea Git.
7. Ejecutar `gitnexus analyze --embeddings`.
8. Verificar con `doctor`, `status`, `show_indexes` y una query.

## 1. Requisitos

```powershell
node -v
npm.cmd -v
git --version
```

Node debe cumplir `^22.18.0 || >=24.11.0`.

Git for Windows es la fuente más sencilla de OpenSSL 3. Si Git está en otra ruta, localizar las DLLs:

```powershell
Get-ChildItem 'C:\Program Files\Git' -Recurse -Filter 'libssl-3-x64.dll' -ErrorAction SilentlyContinue
Get-ChildItem 'C:\Program Files\Git' -Recurse -Filter 'libcrypto-3-x64.dll' -ErrorAction SilentlyContinue
```

## 2. Instalar GitNexus

```powershell
npm.cmd install -g gitnexus@1.6.13-rc.260 --no-audit --no-fund
gitnexus.cmd --version
```

Salida esperada:

```
1.6.13-rc.260
```

Registrar GitNexus en OpenCode e instalar los skills globales:

```powershell
gitnexus.cmd setup -c opencode
```

Salida esperada: `MCP configured for: OpenCode` y `OpenCode skills`. El paso 5 reemplaza la entrada MCP generada por el wrapper con OpenSSL.

Usar siempre `gitnexus.cmd` o `npx.cmd`; el shim `gitnexus.ps1` puede fallar por la política de ejecución de PowerShell.

No ejecutar `gitnexus update` ni `npx gitnexus@latest` mientras `latest` siga siendo `1.6.12`.

## 3. Instalar OpenSSL 3

```powershell
$ossl = Join-Path $env:USERPROFILE '.lbdb\openssl3'
New-Item -ItemType Directory -Force -Path $ossl | Out-Null

Copy-Item 'C:\Program Files\Git\mingw64\bin\libssl-3-x64.dll'    $ossl -Force
Copy-Item 'C:\Program Files\Git\mingw64\bin\libcrypto-3-x64.dll' $ossl -Force

Get-ChildItem $ossl
```

Resultado esperado:

```
libcrypto-3-x64.dll
libssl-3-x64.dll
```

Las DLLs deben estar en el `PATH` del proceso que carga LadybugDB. Copiarlas junto al archivo `.lbug_extension` **no funciona** en Windows.

## 4. Añadir OpenSSL al PATH de usuario

```powershell
$dir = Join-Path $env:USERPROFILE '.lbdb\openssl3'
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = @($userPath -split ';' | Where-Object { $_ -and $_ -ne $dir })
[Environment]::SetEnvironmentVariable('Path', (@($dir) + $parts) -join ';', 'User')

# Solo para la sesión actual:
$env:Path = "$dir;$env:Path"
```

Abrir una terminal nueva después de este paso. Los procesos ya abiertos conservan el `PATH` anterior.

## 5. Configurar el MCP de OpenCode

OpenCode no siempre hereda el `PATH` actualizado. Usar un wrapper que lo anteponga.

Crear `C:\Users\<USUARIO>\.config\opencode\gitnexus-mcp.cmd`:

```bat
@echo off
setlocal
set "PATH=%USERPROFILE%\.lbdb\openssl3;%PATH%"
call "%APPDATA%\npm\gitnexus.cmd" %*
```

Si `npm prefix -g` no es `%APPDATA%\npm`, reemplazar la ruta del `call` por la ubicación real de `gitnexus.cmd`.

Editar `C:\Users\<USUARIO>\.config\opencode\opencode.jsonc` y conservar las claves existentes. Si `setup` ya creó la entrada `gitnexus`, reemplazar únicamente su `command`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "gitnexus": {
      "type": "local",
      "command": ["C:\\Users\\<USUARIO>\\.config\\opencode\\gitnexus-mcp.cmd", "mcp"],
    },
  },
}
```

El comando debe ser una ruta absoluta al wrapper. Reiniciar OpenCode o recargar los MCP tras guardar el archivo.

Prueba manual del wrapper:

```powershell
& "$env:USERPROFILE\.config\opencode\gitnexus-mcp.cmd" --version
```

Debe imprimir `1.6.13-rc.260` sin necesidad de tener OpenSSL en el `PATH` de la shell.

## 6. Preparar el repositorio

GitNexus necesita un repositorio Git para calcular frescura y mostrar `up-to-date`. Si la carpeta no es un repo:

```powershell
git init
```

`analyze --skip-git` indexa la carpeta, pero `status` queda como `registered index`, no `up-to-date`.

## 7. Indexar

```powershell
$env:GITNEXUS_LBUG_EXTENSION_INSTALL = 'auto'
gitnexus.cmd analyze --embeddings
```

La primera ejecución puede tardar varios minutos: descarga el runtime local de embeddings e instala las extensiones `fts`/`vector` en:

```
%USERPROFILE%\.lbdb\extension\0.22.0\win_amd64\
```

Salida correcta: `Repository indexed successfully` y **sin** advertencias de FTS/VECTOR.

## 7.1 Hooks locales de Git (reindexado automático)

Para mantener el grafo fresco sin bloquear ninguna operación, añade cuatro hooks
locales en `.git/hooks` (no se versionan). Git para Windows ejecuta los hooks con
Git Bash, así que los mismos scripts sirven en Windows, macOS y Linux.

### `post-commit` — tras cada commit

```bash
#!/bin/sh
# Reindexa de forma incremental tras cada commit, en segundo plano.
repo_root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0
cd "$repo_root" || exit 0

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    export PATH="$HOME/.lbdb/openssl3:$PATH"
    npm_bin="npx.cmd"
    ;;
  *)
    npm_bin="npx"
    ;;
esac

nohup "$npm_bin" --yes gitnexus@1.6.13-rc.260 analyze --index-only \
  >/dev/null 2>&1 &
```

### `post-merge` — tras `git pull` o `git merge`

```bash
#!/bin/sh
# Tras un pull o merge, delega en post-commit.
hooks_dir=$(git rev-parse --git-path hooks 2>/dev/null) || exit 0
[ -x "$hooks_dir/post-commit" ] && "$hooks_dir/post-commit"
```

### `post-checkout` — solo al cambiar de rama

```bash
#!/bin/sh
# $3 = 1 al cambiar de rama; 0 al extraer archivos sueltos: no reindexar en ese caso.
[ "${3:-1}" = "1" ] || exit 0
hooks_dir=$(git rev-parse --git-path hooks 2>/dev/null) || exit 0
[ -x "$hooks_dir/post-commit" ] && "$hooks_dir/post-commit"
```

### `post-rewrite` — tras `rebase` o `commit --amend`

```bash
#!/bin/sh
# Se ejecuta tras git rebase o git commit --amend.
hooks_dir=$(git rev-parse --git-path hooks 2>/dev/null) || exit 0
[ -x "$hooks_dir/post-commit" ] && "$hooks_dir/post-commit"
```

Instalación y verificación:

```bash
# Crear los cuatro archivos con el contenido anterior y darles permisos.
chmod +x .git/hooks/post-commit .git/hooks/post-merge \
  .git/hooks/post-checkout .git/hooks/post-rewrite

# Probar sin crear un commit real.
git commit --allow-empty -m "chore: test gitnexus hook"
sleep 5
gitnexus status
```

Por qué hooks y no `gitnexus analyze --watch` en Windows:

- Los hooks son event-driven: coste cero en reposo (ni CPU ni locks sobre la base
  LadybugDB), algo crítico con varias sesiones de IA en paralelo.
- Reindexan una sola vez sobre un estado limpio y alineado con `HEAD` (commit,
  merge, cambio de rama o rebase), en lugar de reindexar continuamente mientras
  se editan archivos a medio guardar.

Notas:

- Usa `--index-only` para evitar regenerar embeddings en cada commit; ejecuta
  `gitnexus analyze --embeddings` manualmente cuando quieras refrescar la búsqueda
  vectorial.
- En Windows, guarda los hooks con finales de línea LF y sin extensión `.sh`.
- Si GitNexus está instalado globalmente, puedes sustituir
  `npx --yes gitnexus@1.6.13-rc.260` por `gitnexus` (`gitnexus.cmd` en Windows).
- El proceso en segundo plano no bloquea la operación; si el repositorio está muy
  ocupado, GitNexus serializa la escritura y el estado puede tardar unos segundos
  en pasar a `up-to-date`.
- **Clon nuevo:** Git no ejecuta ni copia hooks de un repo remoto. Tras `git clone`,
  ejecuta `gitnexus analyze --embeddings` una vez, o configura
  `git config --global init.templateDir <ruta-con-hooks>` para instalarlos en clones futuros.

## 8. Verificar

### Estado y capacidades

```powershell
gitnexus.cmd status
gitnexus.cmd status --json
gitnexus.cmd doctor
```

Esperado en `status`:

```
Status: ✅ up-to-date
```

Esperado en `status --json`:

```json
{
  "capabilities": {
    "fts": { "status": "available" },
    "vectorSearch": {
      "status": "vector-index",
      "coverage": "current"
    }
  },
  "status": "up-to-date"
}
```

Esperado en `doctor`:

```
Full-text search: available
VECTOR extension: available
Semantic support: vector-index capable
Support:    ✓ local embeddings supported
```

### Índices FTS reales

```powershell
gitnexus.cmd cypher "CALL show_indexes() RETURN index_name, index_type, extension_loaded"
```

Deben aparecer `file_fts`, `function_fts`, `const_fts` y `property_fts` con `extension_loaded = true`.

### Búsqueda híbrida

```powershell
gitnexus.cmd query "concepto a buscar"
```

En el JSON de salida, `timing.bm25` y `timing.vector` deben ser mayores que cero. Si `vector` es cero, se está usando el fallback de escaneo exacto.

### MCP

En OpenCode deben aparecer las herramientas `gitnexus_*`. Prueba rápida:

```json
{
  "statement": "CALL show_indexes() RETURN index_name, index_type, extension_loaded"
}
```

Llamar `gitnexus_cypher` con ese argumento; debe devolver las tablas FTS con `extension_loaded: true`.

## Troubleshooting

| Síntoma                                                                    | Causa                                                          | Solución                                                                                |
| -------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `404` al descargar `libfts.lbug_extension` o `libvector.lbug_extension`    | GitNexus usa core `0.18.x`; el CDN solo publica `0.19.0+`      | Instalar `gitnexus@1.6.13-rc.260` (core `0.22.0`) y verificar con `gitnexus.cmd doctor` |
| `No se puede encontrar el módulo especificado` / error 126                 | Faltan `libssl-3-x64.dll` o `libcrypto-3-x64.dll` en el `PATH` | Copiarlas a `%USERPROFILE%\.lbdb\openssl3` y añadir esa carpeta al `PATH`               |
| `doctor` dice FTS/VECTOR disponibles, pero `status --json` da `exact-scan` | El índice se construyó antes de cargar las extensiones         | Re-ejecutar `gitnexus.cmd analyze --embeddings` con la misma versión del CLI            |
| `Status: registered index` o `Not a git repository`                        | La carpeta no es un repo Git                                   | `git init` y re-indexar; no usar `--skip-git` si se quiere frescura                     |
| `gitnexus.ps1 no se puede cargar`                                          | Política de ejecución de PowerShell                            | Usar `gitnexus.cmd` o `npx.cmd`                                                         |
| `npx gitnexus` ejecuta `1.6.12`                                            | Hay una caché vieja de npx o el global no está en `PATH`       | `npx.cmd -y gitnexus@1.6.13-rc.260 ...` o corregir el `PATH` de `%APPDATA%\npm`         |
| OpenCode no muestra herramientas GitNexus                                  | Ruta del wrapper incorrecta o JSON inválido                    | Probar el wrapper a mano, validar `opencode.jsonc` y reiniciar OpenCode                 |
| Error `EPERM` al instalar con npx                                          | Archivos bloqueados en la caché                                | Instalar en un prefijo limpio o reintentar; evitar depender de la caché de npx          |

## Mantenimiento

- Mantener GitNexus en `1.6.13-rc.260` hasta que `1.6.13` sea estable.
- Cuando salga la estable:

```powershell
npm.cmd install -g gitnexus@latest --no-audit --no-fund
gitnexus.cmd doctor
gitnexus.cmd analyze --embeddings
gitnexus.cmd status
```

- Las extensiones `0.22.0` ya quedan cacheadas; si el core sube de versión, se descargarán las de esa versión.
- `.gitnexus/` es local del repo y GitNexus lo excluye en `.git/info/exclude`; no commitearlo.
- Re-indexar después de cambios de código y comprobar `status` antes de confiar en el grafo.
