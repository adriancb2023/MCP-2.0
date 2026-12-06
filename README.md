# MCP 2.0 (`mcp2-core`) — Documentación Eficiente, Memoria Persistente y Sistema de Diseño RAG

> **Estado del repositorio:** Implementado en **100% Node.js / TypeScript** (paquete `mcp2-core`, Node `>=22.5` con `node:sqlite`, MCP `2026-07-28`, `@modelcontextprotocol/server@2.4.0`, `stdio` + `streamable-http`).

Servidor **MCP 2.0** diseñado para **ahorrar tokens en el agente** y dotar a cualquier cliente de IA de **memoria persistente en SQLite FTS5, reglas globales, conocimiento de errores multi-proyecto y un RAG de Sistema de Diseño compartido entre Diseño y Desarrollo**.

---

## Instalación rápida (desde GitHub, sin registro en npm)

**Requisitos:** **Node.js >= 22.5** (incluye `node:sqlite` nativo, sin compilación C++). El repositorio ya incluye `dist/` compilado listo para Windows, macOS y Linux.

### 1. Instalar el paquete globalmente

```bash
# Funciona incluso SIN tener `git` en el PATH (con npm o pnpm):
npm install -g https://github.com/adriancb2023/MCP-2.0/archive/refs/heads/main.tar.gz
# o con pnpm:
pnpm add -g https://github.com/adriancb2023/MCP-2.0/archive/refs/heads/main.tar.gz

# Alternativa si ya tienes `git` en tu PATH:
npm install -g github:adriancb2023/MCP-2.0
pnpm add -g github:adriancb2023/MCP-2.0

# Ejecución puntual sin instalar globalmente:
npx -y github:adriancb2023/MCP-2.0 --help
pnpm dlx github:adriancb2023/MCP-2.0 --help
```

### 2. Conectar tus clientes MCP (1 comando)

Configura `mcp2-core` de forma global para que siga dinámicamente el proyecto abierto mediante **MCP `roots`**, `workspace_root` o `cwd` (sin quedar atado a una sola carpeta):

```bash
# Detecta y configura clientes instalados (Claude Desktop, Claude Code, Cursor, VS Code/Copilot, OpenCode, Windsurf, Cline, Roo)
mcp2-connect --scope global --harness auto

# O elige clientes concretos:
mcp2-connect --scope global --harness claude-desktop,claude,cursor,copilot,opencode
```

Comprueba el estado de la instalación y obtén *snippets* listos para copiar cuando quieras:

```bash
mcp2-connect --doctor
mcp2-connect --print-config
```

*(Si prefieres configuración local por repositorio con reglas y hooks de Claude Code `.mjs`, usa `mcp2-init --workspace "/ruta/al/proyecto" --harness auto`.)*

---

## Cómo funciona (en la práctica)

En lugar de exponer 20–30 herramientas con esquemas enormes en cada turno, `mcp2-core` sigue el patrón **Code Mode (2 tools: `search` + `execute`) + Resources + Prompts + Skills**:

1. **Al iniciar sesión o abrir un proyecto:**
   - Detecta el repositorio activo por **MCP `roots`**, parámetro `workspace_root` o `cwd` (en modo global tipo Claude Desktop sin carpeta abierta, funciona en modo *unbound* para reglas globales y conocimiento cross-project sin contaminar tu `$HOME`).
   - En la primera interacción con un repositorio nuevo (`needs_setup: true`), el servidor orienta al agente para acordar carpeta de documentación (`docs_dir`), extensiones delegadas, rutas permitidas/bloqueadas y `auto_capture`, guardándolo en `workspace_prefs` con `workspace.configure`.
2. **Al consultar contexto y Sistema de Diseño antes de investigar a ciegas (`search` / `memory://*`):**
   - `search(target="all" | "memory" | "code_knowledge" | "rules" | "design_system" | "policy" | "schema" | "templates" | "capabilities" | "projects")` busca primero con **SQLite FTS5 BM25** (<5 ms, cero modelos en RAM) y devuelve hits compactos (`detail_level="compact"`) para no inflar el contexto.
   - `memory://design-system` y `search(target="design_system", query="...", detail_level="full")` funcionan como un **RAG local del Sistema de Diseño del equipo** (colores, tipografía, espaciado, componentes, accesibilidad y reglas *Do/Don't*) sin tener que volcar guías gigantes en cada prompt.
   - Si no hay hits FTS5 o pides `mode="hybrid"` / `"semantic"`, activa búsqueda vectorial *lazy* y fusión **RRF** (en `design_system_entries` también se indexa un vector rápido TF-IDF de 512 dims al guardar).
   - Con `detail_level="full"` o `include_links=true`, resuelve relaciones de grafo en `knowledge_links` (`caused_by`, `solved_by`, `supersedes`, `relates_to`, `enforced_by`) entre memorias de proyecto, fixes cross-project, reglas globales y piezas del sistema de diseño (`dsx_*`).
3. **Al crear o actualizar documentos, memoria y Sistema de Diseño (`execute` en lotes `ops[]`):**
   - **Salida exclusiva `.yaml` / `.yml` / `.md`:** los `.md` se guardan como Markdown (ideales para documentación narrativa, especificaciones y tablas), los `.yaml`/`.yml` como YAML (ideales para plantillas y parches AST por clave con comentarios), y los `.json`/`.mdc` no protegidos se convierten automáticamente a `.yaml`. Archivos de código (`.ts`, `.py`, etc.) o rutas en `blocked_paths` (`package.json`, `tsconfig.json`, `.env*`) quedan bloqueados por política.
   - **Auto-captura pasiva:** crear o parchear documentos vía `doc.create`, `md.section`, `yaml.patch` o `json.patch` indexa automáticamente un mapa compacto (`summary`) y un extracto en `details` (hasta 4.800 chars) dentro de `memory_entries` + `memory_fts`, listo para buscarse en sesiones futuras.
   - **Reglas generales y conocimiento:** `rule.upsert` guarda reglas independientes de proyecto (`global_rules`), `memory.upsert` / `memory.supersede` guarda decisiones y `knowledge.record` guarda errores/recetas compartidos entre repositorios.
   - **Sistema de Diseño RAG (`design_system.*` + CLI `mcp2-design`):** Diseño puede guardar tokens/reglas con el prompt interactivo `/design-system` (o importar JSON de Figma/W3C `$value` o Markdown `.md`) y exportar un paquete portable `design-system.yaml` / `.md`; Desarrollo lo importa con `mcp2-design import design-system.yaml` o `design_system.import` y el agente lo consulta vía MCP bajo demanda.

---

## Tabla de contenidos

- [Instalación rápida (desde GitHub, sin registro en npm)](#instalación-rápida-desde-github-sin-registro-en-npm)
- [Cómo funciona (en la práctica)](#cómo-funciona-en-la-práctica)
- [1. Problema que resuelve](#1-problema-que-resuelve)
- [2. Arquitectura general](#2-arquitectura-general)
- [3. Cómo se integra con el harness](#3-cómo-se-integra-con-el-harness)
- [4. Llamadas MCP exactas (Superficie mínima)](#4-llamadas-mcp-exactas-superficie-mínima)
  - [4.1. `search` — Descubrimiento, plantillas y consultas](#41-search--descubrimiento-plantillas-y-consultas)
  - [4.2. `execute` — Operaciones sobre archivos y memoria](#42-execute--operaciones-sobre-archivos-y-memoria)
  - [4.3. `Resources`, `Prompts` y `MCP Skills`](#43-resources-prompts-y-mcp-skills)
- [5. Sistema 1: Salida Exclusiva YAML y Markdown (`.yaml`, `.yml`, `.md`)](#5-sistema-1-salida-exclusiva-yaml-y-markdown-yaml-yml-md)
- [6. Sistema 2: Memoria + Reglas Globales + Grafo de Conocimiento](#6-sistema-2-memoria--reglas-globales--grafo-de-conocimiento)
  - [6.1. Taxonomía: qué se guarda y dónde](#61-taxonomía-qué-se-guarda-y-dónde)
  - [6.2. Modelo de datos en SQLite + FTS5 + Grafo](#62-modelo-de-datos-en-sqlite--fts5--grafo)
  - [6.3. Ciclo de vida: captura, deduplicación y recuperación](#63-ciclo-de-vida-captura-deduplicación-y-recuperación)
  - [6.4. Sistema de Diseño RAG compartido (Diseño → Desarrollo)](#64-sistema-de-diseño-rag-compartido-diseño--desarrollo)
- [7. Sistema 3: Scripts desacoplados de Embeddings (opcional / lazy)](#7-sistema-3-scripts-desacoplados-de-embeddings-opcional--lazy)
- [8. Estructura del proyecto](#8-estructura-del-proyecto)
- [9. Opciones avanzadas (HTTP compartido, desarrollo local y tests)](#9-opciones-avanzadas-http-compartido-desarrollo-local-y-tests)
- [10. Estado de implementación](#10-estado-de-implementación)

---

## 1. Problema que resuelve

En un flujo tradicional con agentes de programación:
- **Desperdicio de *output tokens*:** Cada vez que el harness crea o edita un `ADR`, un `README`, un `docker-compose.yml`, un workflow de GitHub Actions o una matriz YAML desde cero, el modelo principal genera sintaxis repetitiva en vez de pasar solo variables o parches incrementales.
- **Desperdicio de *input tokens*:** Cargar archivos `MEMORY.md` enormes o decenas de definiciones de tools MCP al inicio de cada sesión quema miles de tokens antes de escribir la primera línea útil.
- **Amnesia entre proyectos:** Los errores de compilación, reglas de linter conflictivas, antipatrones y soluciones que costaron 10 turnos en el *Proyecto A* se vuelven a repetir desde cero en el *Proyecto B*.

Este servidor centraliza ambas necesidades en un único MCP ligero y local.

---

## 2. Arquitectura general

```mermaid
flowchart LR
    H["Harness / Cliente IA (Antigravity, Claude Code, Cursor, VS Code, OpenCode)"]
    R["MCP Skill + Regla / Hook del Harness"]
    M["MCP 2.0 Server (stdio / streamable-http)"]
    CM["Code Mode Router (search / execute)"]
    DOC["Doc Engine (Eta + YAML AST + MD Patcher + FilePolicy)"]
    MEM["Memory & Knowledge Engine (node:sqlite + FTS5 + Rules + Links)"]
    EMB["Scripts Node de Embeddings (Batch & Lazy Query)"]
    FS["Workspace Files (.yaml, .yml, .md)"]
    DB[("~/.mcp2-memory/knowledge.db")]

    H -->|"Carga instrucciones bajo demanda"| R
    H -->|"Llamadas compactas JSON-RPC"| M
    M --> CM
    CM --> DOC
    CM --> MEM
    DOC -->|"Solo .yaml/.yml/.md"| FS
    MEM <-->|"FTS5 + Grafo + Global Rules"| DB
    MEM -.->|"Fallback o modo híbrido"| EMB
    EMB <-->|"Indexa pendientes en batch"| DB
    MEM -.->|"Exportación .yaml / .md"| DOC
```

### Principios de diseño

| Principio | Implementación | Impacto en tokens |
| :--- | :--- | :--- |
| **Superficie mínima (Code Mode)** | Solo 2 herramientas públicas (`search`, `execute`) | Elimina el *schema bloat* de 15–30 tools |
| **Respuestas ultracompactas** | Devuelve IDs, conteos y diffs breves en lugar de archivos enteros | Reduce *input tokens* en turnos siguientes |
| **Parcheo estructural** | Edita claves YAML con puntos/corchetes o secciones Markdown sin reescribir todo | Ahorra hasta ~80–95% en actualizaciones puntuales |
| **Memoria indexada bajo demanda** | Búsqueda SQLite FTS5 con *top-K* compacto | Evita volcar historiales largos al prompt |
| **Conocimiento y reglas cross-project** | Base global compartida + aislamiento por `project_id` + `global_rules` | Reutiliza reglas y soluciones entre repos |

---

## 3. Cómo se integra con el harness

> **Nota técnica importante:** Por diseño del protocolo MCP, un servidor MCP **no puede interceptar por sí solo** las herramientas nativas del cliente (como `write_file` o `edit_file`).

Para que el harness delegue automáticamente la documentación y la memoria al MCP, el sistema usa **tres capas de integración** (de menor a mayor fuerza):

1. **MCP Skill (`io.modelcontextprotocol/skills`):** El servidor expone `skill://mcp2-core/SKILL.md` mediante `skills/list` y `skills/get`, enseñando al modelo cuándo usar `search` y `execute`.
2. **Regla de proyecto / usuario (`AGENTS.md`, `.cursor/rules/*.mdc`, `CLAUDE.md`, `.github/copilot-instructions.md`):** Instrucción explícita generada con `mcp2-init` / `workspace.configure(sync_rules: true)`.
3. **Pre-Tool Hook + SessionStart Hook (en Claude Code):** Scripts `.mjs` portables en `.claude/hooks/` que leen en vivo `workspace_prefs` y `global_rules` desde SQLite, permitiendo editar código libremente y redirigiendo escrituras nativas de `.yaml`/`.yml`/`.md` (excepto `CLAUDE.md` y `AGENTS.md`) hacia `mcp2-core:execute`.

---

## 4. Llamadas MCP exactas (Superficie mínima)

El servidor expone únicamente **2 Tools** (además de **Resources**, **Prompts**, **MCP Roots** y `server/discover` para MCP `2026-07-28`):

| Primitiva | Nombre | Propósito |
| :--- | :--- | :--- |
| **RPC (MCP 2.0)** | `server/discover` | Anuncia versión (`2026-07-28` + fallback *legacy*), capacidades y `ttlMs` |
| **Tool** | `search` | Consulta memoria (`memory`), fixes (`code_knowledge`), reglas (`rules`), Sistema de Diseño (`design_system`), `all`, `schema`, `policy`, `templates`, `capabilities` o `projects` (`readOnlyHint`) |
| **Tool** | `execute` | Ejecuta un lote de operaciones sobre archivos (`.yaml`/`.yml`/`.md`), memoria, enlaces, reglas globales, Sistema de Diseño (`design_system.*`), configuración o embeddings |
| **Resource** | `memory://index` | Índice compacto de proyectos, decisiones activas, reglas globales activas y conocimiento top |
| **Resource** | `memory://rules` | Reglas globales activas independientes de cualquier proyecto |
| **Resource** | `memory://design-system` | Índice compacto del Sistema de Diseño activo del equipo (tokens, componentes y categorías RAG) |
| **Resource** | `memory://schema` | Esquema completo de tablas SQLite, relaciones `knowledge_links`, taxonomías y presets por harness |
| **Resource** | `memory://project/{project_id}` | Contexto, enlaces y preferencias activas de cada proyecto |
| **Resource** | `templates://catalog` | Lista de plantillas Eta disponibles y variables requeridas |
| **Prompts** | `context`, `setup`, `save`, `doc`, `design-system` | Atajos `/` en Antigravity, Claude Code, VS Code Copilot y Claude Desktop |
| **Skill** | `skill://mcp2-core/SKILL.md` | Guía compacta de uso (*progressive disclosure*) para el agente |

---

### 4.1. `search` — Descubrimiento, plantillas y consultas

Un único endpoint de lectura con filtros estrictos (`target`, `query`, `project_id`, `workspace_root`, `kinds`, `language`, `framework`, `tags`, `scope`, `status`, `mode`, `detail_level`, `include_links`, `limit`).

#### Ejemplo A: Buscar si un error ya ocurrió en otro proyecto

**Llamada del harness:**
```json
{
  "tool": "search",
  "arguments": {
    "target": "code_knowledge",
    "query": "pydantic v2 model_validator before mode AttributeError",
    "kinds": ["error_fix", "antipattern"],
    "language": "python",
    "limit": 3
  }
}
```

**Respuesta compacta del MCP (~90 tokens en lugar de leer logs/archivos):**
```json
{
  "hits": [
    {
      "id": "ck_01J9X4K",
      "source": "code_knowledge",
      "kind": "error_fix",
      "scope": "global",
      "origin_project_id": "billing-api",
      "title": "model_validator(mode='before') recibe dict o instancia",
      "solution": "Comprobar isinstance(data, dict) antes de hacer data.get(...).",
      "verified_with": "pytest tests/test_models.py",
      "score": 0.94
    }
  ],
  "total": 1,
  "search_mode_used": "fts"
}
```

#### Ejemplo B: Consultar decisiones de negocio y estructurales antes de tocar un módulo

```json
{
  "tool": "search",
  "arguments": {
    "target": "memory",
    "project_id": "mcp-2.0",
    "kinds": ["business_decision", "structural_decision"],
    "query": "autenticacion stateless tokens",
    "include_links": true,
    "limit": 5
  }
}
```

#### Ejemplo C: Descubrir plantillas o capacidades del motor

```json
{
  "tool": "search",
  "arguments": {
    "target": "templates",
    "query": "adr readme"
  }
}
```

#### Ejemplo D: Consultar tokens o reglas del Sistema de Diseño como RAG

```json
{
  "tool": "search",
  "arguments": {
    "target": "design_system",
    "query": "botón primario color y accesibilidad",
    "detail_level": "full",
    "include_links": true,
    "limit": 5
  }
}
```

---

### 4.2. `execute` — Operaciones sobre archivos y memoria

Permite enviar **una operación o un lote (*batch*) de operaciones** en `ops[]` dentro de una sola llamada JSON-RPC:

#### Ejemplo A: Crear un `.md` desde plantilla sin generar boilerplate en el LLM

**Llamada del harness (~45 tokens de salida vs. ~600 tokens escribiendo el documento a mano):**
```json
{
  "tool": "execute",
  "arguments": {
    "ops": [
      {
        "op": "doc.create",
        "template": "adr",
        "path": "@docs/adr/0001-sqlite-fts5-memory.md",
        "vars": {
          "number": "0001",
          "title": "Usar SQLite + FTS5 como motor de memoria local",
          "status": "Accepted",
          "context": "Se requiere búsqueda instantánea sin levantar servicios externos.",
          "decision": "SQLite en modo WAL con tablas virtuales FTS5 y links tipados.",
          "consequences": ["Cero dependencias externas", "Portabilidad en un único fichero .db"]
        }
      }
    ]
  }
}
```

#### Ejemplo B: Parchear un `.yaml` preservando comentarios (incluidas claves con puntos o corchetes)

```json
{
  "tool": "execute",
  "arguments": {
    "ops": [
      {
        "op": "yaml.patch",
        "path": "docker-compose.yml",
        "changes": [
          { "action": "set", "key": "services.api.ports", "value": ["8080:8080"] },
          { "action": "set", "key": "services.api.environment.LOG_LEVEL", "value": "info" },
          { "action": "delete", "key": "services.api.privileged" }
        ],
        "validate_schema": "schemas/compose.schema.json"
      }
    ]
  }
}
```

#### Ejemplo C: Guardar en una sola llamada una decisión + un error resuelto + una regla global + su enlace

```json
{
  "tool": "execute",
  "arguments": {
    "ops": [
      {
        "op": "memory.upsert",
        "kind": "business_decision",
        "title": "El IVA se congela al emitir la factura, no al crear el carrito",
        "summary": "Evita recalcular impuestos si cambia la tasa entre checkout y cobro diferido.",
        "tags": ["billing", "tax", "checkout"]
      },
      {
        "op": "knowledge.record",
        "kind": "error_fix",
        "scope": "global",
        "language": "typescript",
        "framework": "vitest",
        "title": "Error de ESM mock con vi.mock hoisting",
        "symptom": "ReferenceError: Cannot access 'mockFn' before initialization",
        "root_cause": "vi.mock se eleva al inicio del archivo antes de declarar const mockFn.",
        "solution": "Declarar el mock dentro de vi.hoisted(() => ({ mockFn: vi.fn() })).",
        "verified_with": "npx vitest run src/billing.test.ts",
        "tags": ["vitest", "esm", "mocking"]
      },
      {
        "op": "rule.upsert",
        "rule_key": "zod-boundary-validation",
        "category": "coding",
        "title": "Validar entradas externas con Zod",
        "instruction": "Validar payloads HTTP/MCP en la frontera usando Zod.",
        "enforcement": "required"
      }
    ]
  }
}
```

---

### 4.3. `Resources`, `Prompts` y `MCP Skills`

- **`memory://index`:** Devuelve un resumen mínimo con proyectos indexados, últimas decisiones estructurales activas, reglas globales activas y conocimiento top.
- **`memory://rules`:** Lista todas las reglas generales habilitadas independientes de cualquier proyecto.
- **`memory://design-system`:** Índice compacto del Sistema de Diseño activo del equipo (`active_system`, categorías y títulos de piezas RAG listas para consultar bajo demanda).
- **`memory://schema`:** Devuelve tablas SQLite, claves foráneas, relaciones de `knowledge_links` y presets por harness.
- **`memory://project/{project_id}`:** Resumen estructurado del contexto, enlaces y política de archivos del proyecto activo.
- **`templates://catalog`:** Lista de plantillas disponibles y sus variables requeridas.
- **`skill://mcp2-core/SKILL.md`:** Playbook corto (*progressive disclosure*) para que el agente consulte memoria/reglas/diseño antes de actuar y use `execute` para docs/configs.
- **Prompts (`/`):** `context` (cargar contexto activo), `setup` (onboard de políticas del workspace), `save` (guardar decisión/fix), `doc` (crear/parchear YAML/MD) y **`design-system`** (guiar en lenguaje sencillo a Diseño o Dev para capturar, consultar, exportar o importar el Sistema de Diseño).

---

## 5. Sistema 1: Salida Exclusiva YAML y Markdown (`.yaml`, `.yml`, `.md`)

El motor documental genera **únicamente `.yaml`, `.yml` y `.md` en disco**. Los archivos `.md` se conservan como Markdown (más compactos para documentación narrativa, especificaciones y tablas) y los `.yaml`/`.yml` como YAML (ideales para configuraciones, plantillas y parches AST incrementales); si llegan entradas `.json` o `.mdc` (fuera de `blocked_paths`), se convierten automáticamente a `.yaml` devolviendo `converted_from`:

| Modo | Cuándo usarlo | Cómo funciona |
| :--- | :--- | :--- |
| **1. Plantillas o contenido (`doc.create` / `memory.export_docs`)** | `adr`, `readme`, `agents`, `skill`, `cursor-rule`, `claude-rule`, `copilot-instructions`, `github-workflow`, `compose` o contenido raw | Genera `.yaml`/`.yml` o `.md` en disco según la ruta (`.json`/`.mdc` $\rightarrow$ `.yaml`; `.markdown` $\rightarrow$ `.md`). |
| **2. Parcheo incremental (`md.section`, `yaml.patch`, `json.patch`)** | Actualizar secciones o claves concretas | En `.md` actualiza solo la sección Markdown indicada; en `.yaml`/`.yml` usa AST `yaml` v2 preservando comentarios, listas, tablas y claves con puntos o corchetes. |

### Seguridad de archivos
- **Sandboxing de rutas:** Todas las operaciones validan que `path` resuelva dentro del *workspace* activo (bloqueando *path traversal* `../`).
- **Política por proyecto y rutas protegidas:** Por defecto `blocked_paths` protege `package.json`, `package-lock.json`, `tsconfig.json`, `.env` y `.env.*`. Configurable vía `workspace.configure`.
- **Validación previa y `dry_run`:** Los `.yaml`/`.yml` se validan sintácticamente (y contra JSON Schema si se especifica) antes de escribir en disco, con modo `dry_run` para previsualizar el diff.

---

## 6. Sistema 2: Memoria + Reglas Globales + Grafo de Conocimiento

Este sistema separa claramente **cuatro almacenes lógicos dentro de la misma base SQLite**, enlazables entre sí mediante `knowledge_links`:
1. **Memoria de Contexto y Decisiones** (`memory_entries`: por proyecto o global).
2. **Base de Conocimiento de Código** (`code_knowledge`: errores resueltos, lint, tests y antipatrones multi-proyecto).
3. **Reglas Generales Multi-Proyecto** (`global_rules`: instrucciones independientes de cualquier proyecto, filtrables por harness o extensión).
4. **Sistema de Diseño RAG del Equipo** (`design_systems` + `design_system_entries`: fundamentos, colores, tipografía, espaciado, componentes, accesibilidad y reglas *Do/Don't* compartidas de Diseño a Desarrollo).

---

### 6.1. Taxonomía: qué se guarda y dónde

#### A. Memoria de Contexto y Decisiones (`memory_entries`)

| Tipo (`kind`) | Qué almacena | Ejemplos concretos |
| :--- | :--- | :--- |
| `context` | Estado actual del proyecto, entorno, mapa de docs auto-capturados, puntos de entrada | *"Secciones en `aidlc-docs/requirements.md`: Resumen \| FR \| NFR \| Trazabilidad"* |
| `business_decision` | Reglas de negocio, lógica de dominio, excepciones acordadas con producto/cliente | *"Los reembolsos parciales no devuelven gastos de envío salvo fallo logístico."* |
| `structural_decision` | Arquitectura, elección de librerías, límites entre capas, esquemas de datos | *"Se usa Clean Architecture sin ORM; queries SQL explícitas en `src/repos/`."* |
| `convention` | Estilo del repo, nomenclatura, flujo de ramas, preferencias del usuario | *"Commits en español imperativo; prohibido usar `any` en TypeScript."* |

Cada decisión incluye estado (`active`, `superseded`, `deprecated`) y campo `supersedes_id` para mantener historial sin confundir al agente con reglas viejas.

#### B. Base de Conocimiento de Código (`code_knowledge`)

| Tipo (`kind`) | Qué almacena | Campos clave |
| :--- | :--- | :--- |
| `error_fix` | Errores cometidos en cualquier proyecto y cómo se resolvieron | `symptom`, `root_cause`, `solution`, `verified_with` |
| `test_pattern` | Fallos de tests, configuración de mocks/fixtures, estrategias para flakiness | `framework`, `symptom`, `solution`, `verified_with` |
| `lint_rule` | Reglas de ESLint/Ruff/Prettier/TSConfig conflictivas y su ajuste correcto | `framework`, `symptom`, `solution` |
| `antipattern` | Malas prácticas detectadas en el código del usuario o librerías concretas | `bad_example`, `good_example`, `root_cause`, `severity` |
| `snippet_recipe` | Patrones probados que funcionan bien en el stack del usuario | `language`, `solution`, `good_example`, `verified_with` |

---

### 6.2. Modelo de datos en SQLite + FTS5 + Grafo

Ubicación fuera de cualquier repo para sobrevivir entre proyectos (configurable vía `MCP2_DB_PATH` o `--db`):
- Windows: `%USERPROFILE%\.mcp2-memory\knowledge.db`
- Linux/macOS: `~/.mcp2-memory/knowledge.db`

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- 1. Proyectos registrados
CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    root_path TEXT,
    stack_json TEXT DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 2. Memoria de contexto, negocio y arquitectura
CREATE TABLE memory_entries (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN (
        'context', 'business_decision', 'structural_decision', 'convention'
    )),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    details TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deprecated')),
    supersedes_id TEXT REFERENCES memory_entries(id) ON DELETE SET NULL,
    tags_json TEXT DEFAULT '[]',
    source_files_json TEXT DEFAULT '[]',
    dedup_hash TEXT UNIQUE,
    hit_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 3. Base de conocimiento de código cross-project
CREATE TABLE code_knowledge (
    id TEXT PRIMARY KEY,
    origin_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'project')),
    kind TEXT NOT NULL CHECK (kind IN (
        'error_fix', 'test_pattern', 'lint_rule', 'antipattern', 'snippet_recipe'
    )),
    language TEXT,
    framework TEXT,
    severity TEXT DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high', 'critical')),
    title TEXT NOT NULL,
    symptom TEXT,
    root_cause TEXT,
    solution TEXT NOT NULL,
    bad_example TEXT,
    good_example TEXT,
    verified_with TEXT,
    tags_json TEXT DEFAULT '[]',
    dedup_hash TEXT UNIQUE,
    times_reused INTEGER NOT NULL DEFAULT 0,
    last_reused_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 4. Grafo ligero de relaciones (decisiones <-> errores <-> reglas globales)
CREATE TABLE knowledge_links (
    from_id TEXT NOT NULL,
    to_id TEXT NOT NULL,
    relation TEXT NOT NULL CHECK (relation IN (
        'caused_by', 'solved_by', 'supersedes', 'relates_to', 'enforced_by'
    )),
    created_at TEXT NOT NULL,
    PRIMARY KEY (from_id, to_id, relation)
);

-- 5. Reglas generales independientes de cualquier proyecto
CREATE TABLE global_rules (
    id TEXT PRIMARY KEY,
    rule_key TEXT UNIQUE,
    category TEXT NOT NULL DEFAULT 'general'
        CHECK (category IN ('general', 'coding', 'docs', 'workflow', 'security', 'harness')),
    title TEXT NOT NULL,
    instruction TEXT NOT NULL,
    applies_to_harnesses_json TEXT NOT NULL DEFAULT '["*"]',
    applies_to_extensions_json TEXT NOT NULL DEFAULT '["*"]',
    enforcement TEXT NOT NULL DEFAULT 'guideline'
        CHECK (enforcement IN ('required', 'guideline', 'prefer')),
    priority INTEGER NOT NULL DEFAULT 100,
    enabled INTEGER NOT NULL DEFAULT 1,
    tags_json TEXT DEFAULT '[]',
    dedup_hash TEXT UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 6. Preferencias y política de archivos YAML + Markdown por proyecto/harness
CREATE TABLE workspace_prefs (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    workspace_root TEXT NOT NULL,
    harness_profile TEXT NOT NULL DEFAULT 'generic',
    docs_dir TEXT NOT NULL DEFAULT 'docs',
    managed_extensions_json TEXT NOT NULL DEFAULT '[".yaml",".yml",".md"]',
    blocked_extensions_json TEXT NOT NULL DEFAULT '[]',
    allowed_paths_json TEXT NOT NULL DEFAULT '[]',
    blocked_paths_json TEXT NOT NULL DEFAULT '["package.json","package-lock.json","tsconfig.json",".env",".env.*"]',
    preferred_format TEXT DEFAULT 'yaml+md',
    auto_capture INTEGER NOT NULL DEFAULT 1,
    configured INTEGER NOT NULL DEFAULT 0,
    configured_at TEXT,
    updated_at TEXT NOT NULL
);

-- 7. Sistema de Diseño RAG compartido entre Diseño y Desarrollo (SCHEMA_VERSION = 6)
CREATE TABLE design_systems (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    version TEXT NOT NULL DEFAULT '1.0.0',
    owner_team TEXT,
    description TEXT,
    principles_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE design_system_entries (
    id TEXT PRIMARY KEY, -- prefijo dsx_*
    system_id TEXT NOT NULL REFERENCES design_systems(id) ON DELETE CASCADE,
    category TEXT NOT NULL CHECK (category IN (
        'foundation', 'color', 'typography', 'spacing', 'component',
        'pattern', 'accessibility', 'guideline', 'content', 'iconography', 'other'
    )),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    content TEXT,
    tokens_json TEXT NOT NULL DEFAULT '{}',
    dos_donts_json TEXT NOT NULL DEFAULT '{}',
    tags_json TEXT NOT NULL DEFAULT '[]',
    source_ref TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated')),
    dedup_hash TEXT UNIQUE,
    times_queried INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 8. Índices FTS5 (memory_fts, code_knowledge_fts, design_system_fts) + embeddings
--    embeddings admite source_table IN ('memory_entries', 'code_knowledge', 'design_system_entries')
```

> **Arquitectura FTS5-first + Embeddings por script:** El servidor MCP principal **no carga modelos pesados al arrancar**. Los registros nuevos quedan indexados al instante en `FTS5` (con triggers `INSERT`/`UPDATE`/`DELETE`) y un script independiente los vectoriza bajo demanda.

---

### 6.3. Ciclo de vida: captura, deduplicación y recuperación

```mermaid
sequenceDiagram
    participant U as Usuario
    participant H as Harness / Agente
    participant M as MCP 2.0 (search / execute)
    participant DB as SQLite FTS5

    U->>H: "Arregla este fallo de tests en pytest"
    H->>M: search(target="code_knowledge", query="pytest fixture async loop", language="python")
    M->>DB: Consulta FTS5 + ranking (BM25 + times_reused)
    DB-->>M: Top 3 coincidencias compactas
    M-->>H: Devuelve solo resumen + solución (~100 tokens)
    H->>H: Aplica solución y ejecuta pytest (pasa)
    H->>M: execute(op="knowledge.record" / "knowledge.bump", id/datos)
    M->>DB: Deduplica por hash o incrementa times_reused
    M-->>H: ACK corto ("ok: recorded ck_01J...")
```

1. **Recuperación progresiva (*Two-Tier Retrieval*):**
   - `search(..., detail_level="compact")` devuelve resúmenes breves (`summary`, `solution`, `verified_with`) sin volcar bloques grandes de `details`.
   - Con `detail_level="full"` o `include_links=true` se devuelven `details`, `source_files` y aristas de `knowledge_links`.
2. **Deduplicación inteligente:**
   - Normaliza `dedup_hash` en `memory_entries`, `code_knowledge` y `global_rules` para actualizar/fusionar tags en vez de duplicar filas.
3. **Exportación bidireccional a `.md` o `.yaml`:**
   - `execute(ops=[{"op": "memory.export_docs", "path": "@docs/DECISIONS.md", "fmt": "md"}])` o a `.yaml` genera reportes limpios desde SQLite.

---

### 6.4. Sistema de Diseño RAG compartido (Diseño → Desarrollo)

En lugar de volcar archivos gigantes de CSS o guías estáticas en cada proyecto, el **Sistema de Diseño vive dentro del MCP como un RAG consultable bajo demanda**:

```mermaid
flowchart LR
    D["Equipo de Diseño (Prompt /design-system, Figma/W3C JSON o Guía .md)"] -->|"design_system.upsert / import"| DB[("SQLite FTS5 + Vectores (dsx_*)")]
    DB -->|"design_system.export / mcp2-design export"| PACK["Paquete portable design-system.yaml / .md"]
    PACK -->|"mcp2-design import (archivo o URL HTTPS)"| DEVDB[("MCP local del Equipo Dev")]
    DEVDB -->|"search(target='design_system', query='botón primario')"| AGENT["Agente de Código (solo recibe los tokens y reglas exactos)"]
```

#### Para el equipo de Diseño (crear, sincronizar desde Figma y exportar)
1. **Conectar directamente con Figma Desktop MCP (sin pasar tokens enormes por el chat):** abre el archivo en Figma Desktop con el servidor MCP local activo (`http://127.0.0.1:3845/mcp`) y sincroniza vía CLI o vía MCP:
   ```bash
   mcp2-design sync-figma "https://www.figma.com/design/TU_FILE_KEY/Design-System?node-id=12-34"
   # O sincroniza directamente la selección activa en Figma Desktop:
   mcp2-design sync-figma
   ```
   *(Desde cualquier cliente MCP puedes pedirlo igual y el agente llamará a `execute(ops=[{"op":"design_system.sync_mcp", ...}])`. Si usas el **Figma MCP remoto con OAuth** `https://mcp.figma.com/mcp`, usa el prompt **`/design-system`** con `mode="sync-figma"` para que tu cliente autentique Figma y el agente guarde los tokens/componentes en `mcp2-core` como Agente Puente).*
2. **Captura manual guiada o archivos:** lanza **`/design-system`** para que el agente haga preguntas simples (**colores, tipografía, espaciado, botones/componentes, accesibilidad y Do/Don't**) y los guarde con `design_system.configure` + `design_system.upsert`, o importa un archivo de **Figma / W3C Design Tokens JSON** (`$value`) o **Markdown `.md`** con `design_system.import`.
3. Cuando terminen, exportan un único archivo portable para enviarlo al equipo de desarrollo (por chat, Git, Notion o URL HTTPS):

```bash
# Por CLI:
mcp2-design export design-system.yaml
# O en Markdown legible para humanos:
mcp2-design export design-system.md --fmt md
```

#### Para el equipo de Desarrollo (importar y preguntar al MCP)
1. Importar el paquete en 1 comando (o pedirle al agente que ejecute `design_system.import`, que acepta fichero local, URL HTTPS, Figma JSON o Markdown):

```bash
mcp2-design import design-system.yaml
# También acepta URL HTTPS o tokens Figma JSON directamente:
mcp2-design import https://intranet.empresa.com/design/design-system.yaml
mcp2-design status
```

2. Al programar UI desde cualquier repositorio (o incluso en modo global *unbound*), el agente consulta primero el catálogo compacto (`memory://design-system`) y luego pide solo lo que necesita:

```json
{
  "tool": "search",
  "arguments": {
    "target": "design_system",
    "query": "botón primario colores y foco",
    "detail_level": "full",
    "include_links": true,
    "limit": 5
  }
}
```

> **Categorías RAG soportadas (`dsx_*`):** `foundation`, `color`, `typography`, `spacing`, `component`, `pattern`, `accessibility`, `guideline`, `content`, `iconography`, `other` (con alias automáticos en español e inglés y enlaces en `knowledge_links` hacia decisiones `mem_*` o reglas `gr_*`).

#### Instrucciones rápidas y reglas listas para copiar (Figma MCP + `mcp2-core`)

1. **Conecta `mcp2-core` y el MCP de Figma en tu cliente** (Cursor, Claude, OpenCode o Antigravity):
   ```json
   {
     "mcpServers": {
       "mcp2-core": {
         "command": "mcp2-core",
         "args": ["--transport", "stdio"]
       },
       "figma": {
         "type": "http",
         "url": "https://mcp.figma.com/mcp"
       }
     }
   }
   ```
   *(Si usas **Figma Desktop**, la URL local de Figma es `http://127.0.0.1:3845/mcp` y no requiere añadir `figma` en el IDE para usar `mcp2-design sync-figma` o `design_system.sync_mcp`.)*

2. **Qué pedirle al agente en el día a día:**
   - **Diseño (cosechar desde Figma hacia el RAG):**
     *"Sincroniza este frame de Figma (`https://www.figma.com/design/...?node-id=...`) en nuestro sistema de diseño de `mcp2-core`, dividiendo colores, tipografía, espaciado y componentes con sus reglas Do/Don't."*
   - **Diseño (compartir versión estable con Dev):**
     *"Exporta nuestro sistema de diseño de `mcp2-core` a `design-system.yaml`."* (o por consola `mcp2-design export design-system.yaml`).
   - **Desarrollo (importar y consultar como RAG):**
     `mcp2-design import design-system.yaml` — y al programar: *"Consulta el sistema de diseño en `mcp2-core` antes de crear este formulario y usa sus tokens y reglas exactos."*

3. **Bloque de instrucciones para el agente** *(ya incluido en `skill://mcp2-core/SKILL.md` y en las reglas generadas por `mcp2-init`; puedes copiarlo también en tus Custom Instructions / Claude Project)*:

````markdown
## Protocolo obligatorio de Diseño (Figma MCP + mcp2-core RAG)

1. **Al capturar o actualizar el Sistema de Diseño desde Figma:**
   - Si Figma Desktop MCP (`http://127.0.0.1:3845/mcp`) está disponible, usa `mcp2-core:execute` con `op: "design_system.sync_mcp"` pasando `figma_url` / `node_id` (evita pasar JSON enorme por el chat).
   - Si trabajas conectado al Figma MCP remoto (`https://mcp.figma.com/mcp` con OAuth), actúa como Agente Puente:
     1) Llama primero a Figma `get_variable_defs` (tokens) y `get_design_context` (estructura/componentes).
     2) Normaliza cada bloque y guárdalo en `mcp2-core` con `design_system.configure` + `design_system.upsert` en lotes separados por categoría (`color`, `typography`, `spacing`, `component`, `pattern`, `accessibility`, `guideline`).
     3) Incluye siempre `tokens` limpios, reglas breves `dos` / `donts`, `tags` en español e inglés y `source_ref` con la URL de Figma. Nunca guardes dumps JSX completos ni inventes valores no confirmados.
2. **Al diseñar o implementar UI en cualquier repositorio:**
   - Lee `memory://design-system` al inicio si vas a tocar interfaz visual.
   - Antes de crear componentes o estilos CSS/Tailwind, consulta `mcp2-core:search(target="design_system", query="...", detail_level="full", include_links=true)`.
   - Usa estrictamente los tokens, variantes, estados de foco y restricciones `Do/Don't` devueltos por `mcp2-core`. Prohibido inventar colores hexadecimales, radios o espaciados fuera del RAG.
   - Si existe una excepción aprobada en el proyecto, regístrala con `memory.upsert` y enlázala a la pieza del sistema (`dsx_*`) mediante `memory.link`.
````

---

## 7. Sistema 3: Scripts desacoplados de Embeddings (opcional / lazy)

1. **Escritura instantánea sin bloqueo:** Cuando el agente guarda una decisión o error con `execute`, el MCP solo escribe en SQLite + FTS5. No espera a calcular ningún vector.
2. **Script de indexación en lote (`scripts/embed_sync.mjs` / `mcp2-embed`, sin LLM local):**
   - `--provider tfidf` *(por defecto, 0 descargas)*: vectorización estadística en Node puro.
   - `--provider transformers`: ONNX local en CPU vía `@huggingface/transformers` (opcional).
   - Lanzable por CLI (`npx mcp2-embed sync`) o desde el MCP (`execute(ops=[{"op": "knowledge.reindex_embeddings"}])`).
3. **Búsqueda *FTS5-first* con fallback semántico *lazy*:**
   - `mode="auto"` usa FTS5 primero y recurre a vectores solo si hay 0 hits (o usa RRF con `mode="hybrid"`).

---

## 8. Estructura del proyecto (Paquete npm `mcp2-core`)

```text
MCP-2.0/
├── README.md
├── LICENSE
├── package.json                   # Binarios: mcp2-core, mcp2-server, mcp2-init, mcp2-connect, mcp2-design, mcp2-embed
├── tsconfig.json
├── dist/                          # Compilado listo para npx / pnpm dlx / tarball GitHub (LF)
├── src/
│   ├── cli.ts                     # Binarios `mcp2-core` / `mcp2-server` (stdio y streamable-http)
│   ├── design_cli.ts              # Binario `mcp2-design` (status, export .yaml/.md, import, sync-figma)
│   ├── server.ts                  # McpServer (v2): search, execute, resources, prompts, skills
│   ├── config.ts                  # Rutas workspace, DB global, unbound detection y deriveProjectId
│   ├── security.ts                # Path sandboxing, escritura atómica y resúmenes diff
│   ├── file_policy.ts             # Presets por harness y política exclusiva .yaml/.yml/.md
│   ├── bootstrap.ts               # Escaneo automático de stack + binarios `mcp2-init` / `mcp2-connect`
│   ├── harness_adapters.ts        # Config/reglas/hooks para Claude, Cursor, Copilot, OpenCode, Windsurf, etc.
│   ├── docs_engine/
│   │   ├── templates.ts           # Motor Eta (.yaml/.yml y conversión limpia a .md)
│   │   ├── md_to_yaml.ts          # Rutas .yaml/.yml/.md, markdown<->yaml, tablas y subsecciones
│   │   ├── yaml_patcher.ts        # Parcheo AST con `yaml` preservando comentarios + claves con punto + Ajv
│   │   └── md_patcher.ts          # Inserción/actualización por secciones Markdown
│   └── memory_engine/
│       ├── db.ts                  # node:sqlite WAL (SCHEMA_VERSION=6) + triggers FTS5 + migraciones
│       ├── design_system.ts       # Team Design System RAG (`dsx_*`), export/import YAML/Figma JSON/MD + TF-IDF
│       ├── figma_mcp_sync.ts      # Cliente MCP directo (`design_system.sync_mcp` / `mcp2-design sync-figma`) para Figma Desktop MCP
│       ├── memory_store.ts        # Contexto, negocio, arquitectura y superseded links
│       ├── code_kb.ts             # Errores, tests, lint, antipatrones cross-project
│       ├── global_rules.ts        # Reglas generales multi-proyecto
│       ├── links.ts               # Validación y resolución batch de knowledge_links
│       ├── schema_info.ts         # Auto-descripción para `memory://schema` y `search(target="schema")`
│       ├── auto_capture.ts        # Auto-captura pasiva doc <-> SQLite (summary + details FTS5)
│       ├── embedders.ts           # Proveedores sin LLM (tfidf / @huggingface/transformers)
│       ├── embed_cli.ts           # Binario `mcp2-embed` (sync / query)
│       ├── hybrid_search.ts       # FTS5 BM25 + fallback semántico lazy + RRF
│       └── exporter.ts            # Exportación de memoria a .md / .yaml
├── scripts/
│   ├── embed_sync.mjs             # Indexador batch de registros pendientes
│   └── embed_query.mjs            # Vectorizador puntual lazy
├── templates/                     # Plantillas Eta (adr, living-doc, unit-plan, agents, claude-rule, compose, workflow, readme, skill...)
├── skills/
│   └── mcp2-core/
│       └── SKILL.md               # MCP Skill (io.modelcontextprotocol/skills)
└── tests/                         # Suite node:test (32 tests unitarios, migraciones v6, CLI, Figma MCP sync, Harness v2, ahorro de tokens y E2E stdio/HTTP)
```

---

## 9. Opciones avanzadas (HTTP compartido, desarrollo local y tests)

### Desarrollo local desde el código fuente

```bash
git clone https://github.com/adriancb2023/MCP-2.0.git
cd MCP-2.0
npm install
npm run typecheck
npm test
npm link   # expone mcp2-core, mcp2-server, mcp2-init, mcp2-connect, mcp2-design y mcp2-embed globalmente
```

*(Opcional: para habilitar embeddings neuronales locales en CPU sin LLM instala `npm install @huggingface/transformers`.)*

### Configuración por proyecto (`--scope project`)

Genera reglas, hooks (`.mjs` en Claude Code) y configuración local dentro de un repositorio específico:

```bash
mcp2-init --workspace "C:/ruta/a/tu/proyecto" --harness auto
# Usa --portable si vas a versionar .mcp.json / .vscode/mcp.json en git:
mcp2-init --workspace "C:/ruta/a/tu/proyecto" --harness claude,cursor,copilot --portable
```

### Modo HTTP compartido (`streamable-http` / MCP 2.0 `2026-07-28`)

Permite compartir una misma instancia HTTP local entre varios editores (incluye `/health`, CORS loopback y `--token` Bearer opcional):

```bash
mcp2-server --transport streamable-http --host 127.0.0.1 --port 8765
# Con token opcional:
mcp2-server --transport streamable-http --host 127.0.0.1 --port 8765 --token mi-secreto
```

```json
{
  "servers": {
    "mcp2-core": {
      "type": "http",
      "url": "http://127.0.0.1:8765/mcp"
    }
  }
}
```

---

## 10. Estado de implementación

- [x] **Fase 1 — Esqueleto MCP v2 + `memory_engine`:** `@modelcontextprotocol/server@2.4.0`, `node:sqlite` WAL + triggers FTS5, `global_rules`, `knowledge_links` y `search`/`execute`.
- [x] **Fase 2 — `docs_engine` + `auto_capture` (YAML + Markdown):** `doc.create` (`.yaml`/`.yml`/`.md`), `md.section` (`.md` nativo o `.yaml` AST), `yaml.patch` (AST con comentarios, claves con puntos/corchetes y Ajv) y auto-captura con índice `details` en SQLite.
- [x] **Fase 3 — Scripts de Embeddings sin LLM:** `scripts/embed_sync.mjs`, `scripts/embed_query.mjs`, proveedor `tfidf` / `@huggingface/transformers` y fusión híbrida RRF *lazy*.
- [x] **Fase 4 — Conectividad Universal MCP, `MCP Roots`, `Prompts`, distribución GitHub & E2E:** Soporte multi-cliente (`claude-desktop`, `claude`, `cursor`, `vscode`/`copilot`, `opencode`, `windsurf`, `cline`, `roo`, `antigravity`), schemas compatibles sin `propertyNames`/`nullable`, `annotations`, `MCP roots` + modo global *unbound*, `--doctor` / `--print-config`, `/health` + Bearer token en `streamable-http` y paquete listo con `dist/` para `npm` / `pnpm` desde GitHub.
- [x] **Fase 5 — Team Design System RAG (`dsx_*`), Figma MCP Sync, migración `SCHEMA_VERSION=6` y CLI `mcp2-design`:** Almacén `design_systems` + `design_system_entries` + `design_system_fts` + vector TF-IDF inmediato, consulta RAG vía `search(target="design_system")` y `memory://design-system`, sincronización directa MCP→MCP con Figma Desktop (`design_system.sync_mcp` / `mcp2-design sync-figma`), prompt `/design-system` (incluyendo modo `sync-figma` Agente Puente para Figma remoto OAuth), import/export (`YAML`, tokens Figma/W3C `.json` `$value`, `.md`, HTTPS) y CLI `mcp2-design`.
- [x] **Fase 6 — Integración AIDLC / Harness v2 (`harness-v2-factory`) & Ahorro de Tokens:** Detección automática de `.factory/`, `core/config/mcp.yaml` y `aidlc-docs/`, bloqueo de `journal.yaml`/`audit.yaml`/`known-errors.md`/`.factory/**` en `HARNESS_FILE_PRESETS.aidlc`, soporte completo `.md.eta` (`catalog`, `recommended_templates`, `md.section` con `template`+`vars`, aislamiento ADR defaults), respuestas `compact` sin campos vacíos + `max_chars` en `search`, plantillas `living-doc` y `unit-plan`, reglas de harness en `rulesMarkdown()` y snippet `harness_v2_mcp_yaml` en `mcp2-connect --print-config`.
