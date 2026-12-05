# MCP 2.0 — Token-Saver Docs & Cross-Project Memory Server

> **Estado del repositorio:** Implementado en **100% Node.js / TypeScript** (paquete npm `mcp2-core`, Node `>=22.5` con `node:sqlite`, MCP 2.0 `2026-07-28`, `@modelcontextprotocol/server@2.4.0`, `stdio` + `streamable-http`).

Servidor **MCP 2.0** diseñado para **ahorrar tokens en el harness** y dotar a tus agentes de una **memoria estructurada + base de conocimiento de código multi-proyecto**.

Combina los dos pilares actuales de **MCP 2.0**:
1. **Patrón *Code Mode* (mínima superficie de herramientas):** En lugar de registrar decenas de herramientas con esquemas JSON pesados que consumen contexto en cada turno, el servidor expone una interfaz mínima (`search` + `execute`, más *Resources* y *Skills*) para ejecutar operaciones por lotes y devolver únicamente respuestas compactas.
2. **Especificación MCP `2026-07-28` + SDKs v2 (*Dual-Era*):** Arquitectura *stateless* por petición (`_meta`, `server/discover`), compatibilidad *Dual-Era* para clientes *legacy* (`stdio`) y modernos (`streamable-http`), y distribución de instrucciones mediante **MCP Skills** (`io.modelcontextprotocol/skills`).

---

## Tabla de contenidos

- [1. Problema que resuelve](#1-problema-que-resuelve)
- [2. Arquitectura general](#2-arquitectura-general)
- [3. Cómo se integra con el harness (delegación de `.md`, `.yaml`, etc.)](#3-cómo-se-integra-con-el-harness-delegación-de-md-yaml-etc)
- [4. Llamadas MCP exactas (Superficie mínima)](#4-llamadas-mcp-exactas-superficie-mínima)
  - [4.1. `search` — Descubrimiento, plantillas y consultas](#41-search--descubrimiento-plantillas-y-consultas)
  - [4.2. `execute` — Operaciones sobre archivos y memoria](#42-execute--operaciones-sobre-archivos-y-memoria)
  - [4.3. `Resources` y `MCP Skills` (`skill://`, `memory://`)](#43-resources-y-mcp-skills-skill-memory)
- [5. Sistema 1: Generación y edición de `.md`, `.yaml`, `.json` (Ahorro de tokens)](#5-sistema-1-generación-y-edición-de-md-yaml-json-ahorro-de-tokens)
- [6. Sistema 2: Memoria personalizada + Base de conocimiento de código](#6-sistema-2-memoria-personalizada--base-de-conocimiento-de-código)
  - [6.1. Taxonomía: qué se guarda y dónde](#61-taxonomía-qué-se-guarda-y-dónde)
  - [6.2. Modelo de datos en SQLite + FTS5 + Grafo](#62-modelo-de-datos-en-sqlite--fts5--grafo)
  - [6.3. Ciclo de vida: captura, deduplicación y recuperación](#63-ciclo-de-vida-captura-deduplicación-y-recuperación)
- [7. Sistema 3: Scripts desacoplados de Embeddings (opcional / lazy)](#7-sistema-3-scripts-desacoplados-de-embeddings-opcional--lazy)
- [8. Estructura del proyecto](#8-estructura-del-proyecto)
- [9. Configuración en harnesses y puesta en marcha](#9-configuración-en-harnesses-y-puesta-en-marcha)
- [10. Estado de implementación](#10-estado-de-implementación)

---

## 1. Problema que resuelve

En un flujo tradicional con agentes de programación:
- **Desperdicio de *output tokens*:** Cada vez que el harness crea o edita un `README.md`, un `docker-compose.yml`, un workflow de GitHub Actions o un ADR, el modelo principal genera cientos de líneas de sintaxis repetitiva y las reinyecta en el historial.
- **Desperdicio de *input tokens*:** Cargar archivos `MEMORY.md` enormes o decenas de definiciones de tools MCP al inicio de cada sesión quema miles de tokens antes de escribir la primera línea útil.
- **Amnesia entre proyectos:** Los errores de compilación, reglas de linter conflictivas, antipatrones y soluciones que costaron 10 turnos en el *Proyecto A* se vuelven a repetir desde cero en el *Proyecto B*.

Este servidor centraliza ambas necesidades en un único MCP ligero y local.

---

## 2. Arquitectura general

```mermaid
flowchart LR
    H["Harness / Cliente IA (Antigravity, Claude Code, Cursor, VS Code)"]
    R["MCP Skill + Regla / Hook del Harness"]
    M["MCP 2.0 Server (stdio / streamable-http)"]
    CM["Code Mode Router (search / execute)"]
    DOC["Doc & Config Engine (Eta + YAML/MD Patcher)"]
    MEM["Memory & Knowledge Engine (node:sqlite + FTS5 + Links)"]
    EMB["Scripts Node de Embeddings (Batch & Lazy Query)"]
    FS["Workspace Files (.md, .yaml, .json...)"]
    DB[("~/.mcp2-memory/knowledge.db")]

    H -->|"Carga instrucciones bajo demanda"| R
    H -->|"Llamadas compactas JSON-RPC"| M
    M --> CM
    CM --> DOC
    CM --> MEM
    DOC -->|"Parcheo / Plantillas"| FS
    MEM <-->|"FTS5 + Grafo + Scopes"| DB
    MEM -.->|"Fallback o modo híbrido"| EMB
    EMB <-->|"Indexa pendientes en batch"| DB
    MEM -.->|"Auto-export ADR / Docs"| DOC
```

### Principios de diseño

| Principio | Implementación | Impacto en tokens |
| :--- | :--- | :--- |
| **Superficie mínima (Code Mode)** | Solo 2 herramientas públicas (`search`, `execute`) | Elimina el *schema bloat* de 15–30 tools |
| **Respuestas ultracompactas** | Devuelve IDs, conteos y diffs breves en lugar de archivos enteros | Reduce *input tokens* en turnos siguientes |
| **Parcheo estructural** | Edita claves YAML/JSON o secciones Markdown sin reescribir todo | Ahorra hasta ~80–95% de *output tokens* |
| **Memoria indexada bajo demanda** | Búsqueda SQLite FTS5 con *top-K* compacto | Evita volcar historiales largos al prompt |
| **Conocimiento cross-project** | Base global compartida + aislamiento por `project_id` | Reutiliza soluciones y antipatrones entre repos |

---

## 3. Cómo se integra con el harness (delegación de `.md`, `.yaml`, etc.)

> **Nota técnica importante:** Por diseño del protocolo MCP, un servidor MCP **no puede interceptar por sí solo** las herramientas nativas del cliente (como `write_file` o `edit_file`).

Para que el harness delegue automáticamente la creación/edición de `.md`, `.yaml`, `.yml`, `.toml` o `.json` al MCP, el sistema usa **tres capas de integración** (de menor a mayor fuerza):

1. **MCP Skill (`io.modelcontextprotocol/skills`):** El servidor expone `skill://mcp2-core/SKILL.md` mediante `skills/list` y `skills/get`, enseñando al modelo cuándo y cómo llamar a `search` y `execute` en lugar de escribir texto largo inline.
2. **Regla de proyecto / usuario (`AGENTS.md`, `.cursorrules`, `CLAUDE.md`):** Instrucción explícita:
   > *"Para crear o editar archivos `.md`, `.yaml`/`.yml` o consultar/guardar decisiones y errores conocidos, usa las herramientas del servidor `mcp2-core` en lugar de `write_file`."*
3. **Pre-Tool Hook del harness (opcional, si el cliente lo soporta):** Un hook local que intercepta llamadas nativas `write_file` cuya ruta termine en `.md` / `.yaml` / `.yml` y responde al agente redirigiéndolo a `mcp2-core:execute`.

---

## 4. Llamadas MCP exactas (Superficie mínima)

El servidor expone únicamente **2 Tools** (y soporte estándar de **Resources**, **Prompts**, **MCP Roots** y `server/discover` para MCP `2026-07-28`):

| Primitiva | Nombre | Propósito |
| :--- | :--- | :--- |
| **RPC (MCP 2.0)** | `server/discover` | Anuncia versión (`2026-07-28` + fallback *legacy*), capacidades y `ttlMs` |
| **Tool** | `search` | Busca memoria, conocimiento, reglas globales (`rules`), esquema (`schema`), política (`policy`), plantillas o proyectos (`readOnlyHint`) |
| **Tool** | `execute` | Ejecuta un lote de operaciones sobre archivos (`.md`/`.mdc`/`.yaml`/`.json`), memoria, reglas globales o bootstrap |
| **Resource** | `memory://index` | Índice compacto de proyectos, decisiones activas, reglas globales y conocimiento top |
| **Resource** | `memory://rules` | Reglas globales activas independientes de cualquier proyecto |
| **Resource** | `memory://schema` | Esquema completo de tablas SQLite, relaciones `knowledge_links`, `kinds` y presets por harness |
| **Resource** | `memory://project/{project_id}` | Lista y expone el contexto, enlaces y preferencias de cada proyecto guardado |
| **Resource** | `templates://catalog` | Lista de plantillas disponibles para `.md`, `.yaml`, `.json` |
| **Prompts** | `context`, `setup`, `save`, `doc` | Atajos `/` en Claude Code, VS Code Copilot y Claude Desktop |
| **Skill** | `skill://mcp2-core/SKILL.md` | Guía compacta de uso (*progressive disclosure*) para el agente |

---

### 4.1. `search` — Descubrimiento, plantillas y consultas

Un único endpoint de lectura con filtros estrictos para no saturar el contexto.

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
      "kind": "error_fix",
      "project": "billing-api",
      "title": "model_validator(mode='before') recibe dict o instancia",
      "root_cause": "En mode='before', values puede llegar ya instanciado en revalidaciones.",
      "fix": "Comprobar isinstance(data, dict) antes de hacer data.get(...).",
      "verified_with": "pytest tests/test_models.py",
      "score": 0.94
    }
  ],
  "total": 1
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
    "limit": 5
  }
}
```

#### Ejemplo C: Descubrir plantillas o capacidades del motor de documentos

```json
{
  "tool": "search",
  "arguments": {
    "target": "capabilities",
    "query": "yaml adr readme"
  }
}
```

---

### 4.2. `execute` — Operaciones sobre archivos y memoria

Permite enviar **una operación o un lote (*batch*) de operaciones** en una sola llamada JSON-RPC.

#### Ejemplo A: Crear un `.md` desde plantilla sin generar boilerplate en el LLM

**Llamada del harness (~45 tokens de salida vs. ~600 tokens escribiendo el `.md` a mano):**
```json
{
  "tool": "execute",
  "arguments": {
    "ops": [
      {
        "op": "doc.create",
        "template": "adr",
        "path": "docs/adr/0001-sqlite-fts5-memory.md",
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

**Respuesta del MCP:**
```json
{
  "results": [
    {
      "op": "doc.create",
      "status": "ok",
      "path": "docs/adr/0001-sqlite-fts5-memory.md",
      "bytes": 1142,
      "lines": 44
    }
  ]
}
```

#### Ejemplo B: Parchear un `.yaml` preservando comentarios y formato

**Llamada del harness:**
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

#### Ejemplo C: Guardar en una sola llamada una decisión de negocio + un error resuelto

```json
{
  "tool": "execute",
  "arguments": {
    "ops": [
      {
        "op": "memory.upsert",
        "project_id": "ecommerce-core",
        "kind": "business_decision",
        "title": "El IVA se congela al emitir la factura, no al crear el carrito",
        "summary": "Evita recalcular impuestos si cambia la tasa entre checkout y cobro diferido.",
        "tags": ["billing", "tax", "checkout"],
        "confidence": "confirmed"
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
        "test_command": "npx vitest run src/billing.test.ts",
        "tags": ["vitest", "esm", "mocking"]
      }
    ]
  }
}
```

---

### 4.3. `Resources` y `MCP Skills` (`skill://`, `memory://`)

- **`memory://index`:** Devuelve un resumen mínimo (~150–300 tokens) con proyectos indexados, últimas decisiones estructurales activas y top antipatrones del stack actual.
- **`memory://project/{project_id}`:** Resumen estructurado del contexto del proyecto activo.
- **`templates://catalog`:** Lista de plantillas `.md` / `.yaml` / `.json` disponibles y sus variables requeridas.
- **`skill://mcp2-core/SKILL.md`:** Playbook corto que indica al agente la regla de oro: *consultar `search` antes de investigar a ciegas, usar `execute` para `.md`/`.yaml`, y registrar cada error resuelto o decisión tomada.*

---

## 5. Sistema 1: Salida Exclusiva YAML y Markdown (`.yaml`, `.yml`, `.md`)

El motor documental genera **únicamente `.yaml`, `.yml` y `.md` en disco**. Los archivos `.md` se conservan como Markdown (más compactos para documentación narrativa, especificaciones y tablas) y los `.yaml`/`.yml` como YAML (ideales para configuraciones, plantillas y parches AST incrementales); si llegan entradas `.json` o `.mdc` (fuera de `blocked_paths`), se convierten automáticamente a `.yaml` devolviendo `converted_from`:

| Modo | Cuándo usarlo | Cómo funciona |
| :--- | :--- | :--- |
| **1. Plantillas o contenido (`doc.create` / `memory.export_docs`)** | `adr`, `readme`, `agents`, `skill`, `cursor-rule`, `github-workflow`, `compose` o contenido `.md`/`.yaml`/`.json` | Genera `.yaml`/`.yml` o `.md` en disco según la ruta (`.json`/`.mdc` $\rightarrow$ `.yaml`; `.markdown` $\rightarrow$ `.md`). |
| **2. Parcheo incremental (`md.section`, `yaml.patch`, `json.patch`)** | Actualizar secciones o claves concretas | En `.md` actualiza solo la sección Markdown indicada; en `.yaml`/`.yml` usa AST `yaml` v2 preservando comentarios. |

### Seguridad de archivos
- **Sandboxing de rutas:** Todas las operaciones validan que `path` resuelva dentro del *workspace* activo (bloqueando *path traversal* `../`).
- **Validación previa:** Los `.yaml`/`.yml` se validan sintácticamente (y contra JSON Schema si se especifica) antes de sobrescribir el disco; si falla, se aborta sin corromper el archivo.
- **Modo `dry_run`:** Permite previsualizar el diff resumido antes de escribir si el usuario lo exige.

---

## 6. Sistema 2: Memoria personalizada + Base de conocimiento de código

Este sistema separa claramente **dos almacenes lógicos dentro de la misma base SQLite**:
1. **Memoria de Contexto y Decisiones** (ligada principalmente a cada proyecto, con opción global).
2. **Base de Conocimiento de Código** (global entre todos los proyectos del usuario, filtrable por lenguaje, herramienta o stack).

---

### 6.1. Taxonomía: qué se guarda y dónde

#### A. Memoria de Contexto y Decisiones (`memory_entries`)

| Tipo (`kind`) | Qué almacena | Ejemplos concretos |
| :--- | :--- | :--- |
| `context` | Estado actual del proyecto, entorno, objetivos del sprint, puntos de entrada | *"El microservicio de pagos corre en puerto 8081 detrás de Nginx; staging usa Redis local."* |
| `business_decision` | Reglas de negocio, lógica de dominio, excepciones acordadas con producto/cliente | *"Los reembolsos parciales no devuelven gastos de envío salvo fallo logístico."* |
| `structural_decision` | Arquitectura, elección de librerías, límites entre capas, esquemas de datos | *"Se usa Clean Architecture sin ORM; queries SQL explícitas en `src/repos/`."* |
| `convention` | Estilo del repo, nomenclatura, flujo de ramas, preferencias del usuario | *"Commits en español imperativo; prohibido usar `any` en TypeScript."* |

Cada decisión incluye estado (`active`, `superseded`, `deprecated`) y campo `supersedes_id` para mantener historial sin confundir al agente con reglas viejas.

#### B. Fuente de Conocimiento de Código (`code_knowledge`)

| Tipo (`kind`) | Qué almacena | Campos clave |
| :--- | :--- | :--- |
| `error_fix` | Errores cometidos en cualquier proyecto y cómo se resolvieron | `symptom`, `error_signature`, `root_cause`, `solution`, `diff_snippet` |
| `test_pattern` | Fallos de tests, configuración de mocks/fixtures, estrategias para flakiness | `framework`, `symptom`, `solution`, `test_command` |
| `lint_rule` | Reglas de ESLint/Ruff/Prettier/TSConfig conflictivas y su ajuste correcto | `linter`, `rule_code`, `config_fix`, `rationale` |
| `antipattern` | Malas prácticas detectadas en el código del usuario o librerías concretas | `bad_pattern`, `why_it_fails`, `recommended_pattern`, `severity` |
| `snippet_recipe` | Patrones probados que funcionan bien en el stack del usuario | `language`, `use_case`, `recipe`, `verified_with` |

---

### 6.2. Modelo de datos en SQLite + FTS5 + Grafo

Ubicación sugerida fuera de cualquier repo para sobrevivir entre proyectos:
- Windows: `%USERPROFILE%\.mcp2-memory\knowledge.db`
- Linux/macOS: `~/.mcp2-memory/knowledge.db`

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- 1. Proyectos registrados
CREATE TABLE projects (
    id TEXT PRIMARY KEY,              -- ej. "mcp-2.0" o hash del root path
    name TEXT NOT NULL,
    root_path TEXT,
    stack_json TEXT DEFAULT '[]',     -- ej. ["python", "sqlite", "mcp"]
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 2. Memoria de contexto, negocio y arquitectura
CREATE TABLE memory_entries (
    id TEXT PRIMARY KEY,              -- ej. "mem_01J..."
    project_id TEXT,                  -- NULL si es memoria global del usuario
    kind TEXT NOT NULL CHECK (kind IN (
        'context', 'business_decision', 'structural_decision', 'convention'
    )),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,            -- Versión compacta (1-3 líneas) para ahorrar tokens
    details TEXT,                     -- Detalle extendido (solo se carga si se pide id exacto)
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deprecated')),
    supersedes_id TEXT REFERENCES memory_entries(id),
    tags_json TEXT DEFAULT '[]',
    source_files_json TEXT DEFAULT '[]',
    dedup_hash TEXT UNIQUE,
    hit_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

-- 3. Base de conocimiento de código cross-project
CREATE TABLE code_knowledge (
    id TEXT PRIMARY KEY,              -- ej. "ck_01J..."
    origin_project_id TEXT REFERENCES projects(id),
    scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'project')),
    kind TEXT NOT NULL CHECK (kind IN (
        'error_fix', 'test_pattern', 'lint_rule', 'antipattern', 'snippet_recipe'
    )),
    language TEXT,                    -- python, typescript, sql, bash...
    framework TEXT,                   -- fastapi, vitest, ruff, docker...
    severity TEXT DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high', 'critical')),
    title TEXT NOT NULL,
    symptom TEXT,                     -- Mensaje de error / regla lint / síntoma
    root_cause TEXT,                  -- Por qué ocurrió
    solution TEXT NOT NULL,           -- Qué hacer exactamente
    bad_example TEXT,                 -- Para antipatrones (opcional)
    good_example TEXT,                -- Patrón correcto (opcional)
    verified_with TEXT,               -- Comando de test/lint que validó la solución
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
    id TEXT PRIMARY KEY,              -- ej. "gr_01J..."
    rule_key TEXT UNIQUE,             -- slug estable para actualizar sin duplicar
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

-- 5. Índices FTS5 (búsqueda léxica BM25 instantánea)
CREATE VIRTUAL TABLE memory_fts USING fts5(
    entry_id UNINDEXED,
    title,
    summary,
    details,
    tags,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE code_knowledge_fts USING fts5(
    entry_id UNINDEXED,
    title,
    symptom,
    root_cause,
    solution,
    language,
    framework,
    tags,
    tokenize = 'unicode61 remove_diacritics 2'
);

-- 6. Tabla de embeddings desacoplada (poblada por scripts en batch)
CREATE TABLE embeddings (
    entry_id TEXT NOT NULL,
    source_table TEXT NOT NULL CHECK (source_table IN ('memory_entries', 'code_knowledge')),
    model_name TEXT NOT NULL,         -- ej. "intfloat/multilingual-e5-small"
    dims INTEGER NOT NULL,            -- ej. 384
    vector_blob BLOB NOT NULL,        -- float32 empaquetado (o sqlite-vec)
    content_hash TEXT NOT NULL,       -- detecta si el texto cambió para re-vectorizar
    embedded_at TEXT NOT NULL,
    PRIMARY KEY (entry_id, model_name)
);
```

> **Arquitectura FTS5-first + Embeddings por script:** El servidor MCP principal **no carga modelos pesados al arrancar** (~15 MB de RAM, arranque en <50 ms). Los registros nuevos quedan indexados al instante en `FTS5` (con tags bilingües) y un script independiente los vectoriza en segundo plano o bajo demanda.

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
   - `search` devuelve **solo** `id`, `title`, `summary` / `root_cause`, `solution` y `verified_with` (nunca bloques enormes de `details` o `good_example` salvo que el agente pida `detail_level="full"`).
   - Esto garantiza que consultar 5 recuerdos cueste **~150–250 tokens** en total.
2. **Deduplicación inteligente:**
   - Antes de insertar, el servidor normaliza `kind + language + title/symptom` en un `dedup_hash`. Si ya existe, actualiza `updated_at` o incrementa `times_reused` en vez de crear basura duplicada.
3. **Auto-sincronización opcional con Sistema 1:**
   - Mediante `execute(op="memory.export_docs")`, el servidor puede generar o actualizar automáticamente archivos como `docs/decisions/DECISIONS.md` o `docs/KNOWN_PITFALLS.md` desde SQLite sin gastar *output tokens* del modelo del harness.

---

## 7. Sistema 3: Scripts desacoplados de Embeddings (opcional / lazy)

Separar la generación de embeddings del núcleo del servidor MCP resuelve el clásico dilema entre **velocidad/ligereza** y **búsqueda semántica**:

### Cómo funciona el diseño desacoplado

1. **Escritura instantánea sin bloqueo:** Cuando el agente guarda una decisión o error con `execute`, el MCP solo escribe en SQLite + FTS5. No espera a calcular ningún vector.
2. **Script de indexación en lote (`scripts/embed_sync.mjs` / `mcp2-embed`, sin LLM local):**
   - Lee únicamente los registros pendientes (`content_hash` nuevo o modificado respecto a la tabla `embeddings`).
   - Vectoriza en **batch** dentro del propio script Node.js, **sin requerir Python, Ollama ni ningún LLM local**, eligiendo proveedor:
     - `--provider tfidf` *(por defecto, 0 descargas)*: vectorización estadística (feature hashing + 3-gramas) en Node puro.
     - `--provider transformers`: ONNX local en CPU vía `@huggingface/transformers` (ej. `Xenova/multilingual-e5-small` para ES+EN; sin servidor LLM ni APIs).
   - Se puede ejecutar por:
     - **CLI manual / cron / npm bin:** `node scripts/embed_sync.mjs` o `npx mcp2-embed sync`
     - **Disparo desde el MCP:** El agente llama a `execute(ops=[{"op": "knowledge.reindex_embeddings"}])` para lanzarlo en segundo plano.
3. **Búsqueda *FTS5-first* con fallback semántico *lazy*:**
   - **Por defecto (`mode="auto"`):** `search` consulta primero `FTS5 + BM25` (`node:sqlite`, `<5 ms`, cero modelos en RAM).
   - **Activación semántica:** Si `FTS5` devuelve `0` resultados (o el agente pide `mode="hybrid"` / `"semantic"`), el servidor invoca el vectorizador sobre `embeddings` (`scripts/embed_query.mjs` en subproceso aislado si usa ONNX) y fusiona el ranking con **RRF (*Reciprocal Rank Fusion*)**.
   - Si no existe ningún modelo/vector generado, hace fallback limpio a FTS5 sin errores.

```text
[MCP Server Core (ligero)] ──(90% consultas: <5ms)──▶ node:sqlite FTS5 + Tags
         │
         └──(solo si 0 hits o mode="hybrid")──▶ [scripts/embed_query.mjs] ──▶ Tabla embeddings
         
[scripts/embed_sync.mjs (cron / tarea background)] ──(batch)──▶ Vectoriza pendientes en SQLite
```

---

## 8. Estructura del proyecto (Paquete npm `mcp2-core`)

```text
MCP2.0/
├── README.md
├── package.json                   # Paquete npm ESM (bin: mcp2-server, mcp2-init, mcp2-embed)
├── tsconfig.json
├── src/
│   ├── cli.ts                     # Binario `mcp2-server` (stdio y streamable-http MCP 2.0)
│   ├── server.ts                  # McpServer (v2): search, execute, resources, loadSkills
│   ├── config.ts                  # Rutas workspace, DB global y deriveProjectId
│   ├── security.ts                # Path sandboxing, escritura atómica y resúmenes diff
│   ├── bootstrap.ts               # Escaneo automático de stack + binario `mcp2-init`
│   ├── harness_adapters.ts        # Generadores para Claude Code (.mjs hooks), Cursor, VS Code y Antigravity
│   ├── docs_engine/
│   │   ├── templates.ts           # Motor Eta para .md / .yaml / .json
│   │   ├── yaml_patcher.ts        # Parcheo AST con `yaml` preservando comentarios + Ajv JSON Schema
│   │   └── md_patcher.ts          # Inserción/actualización por secciones Markdown
│   └── memory_engine/
│       ├── db.ts                  # node:sqlite WAL + triggers FTS5 + tabla embeddings
│       ├── memory_store.ts        # Contexto, negocio, arquitectura y superseded links
│       ├── code_kb.ts             # Errores, tests, lint, antipatrones cross-project
│       ├── auto_capture.ts        # Bucle pasivo doc <-> memoria sin tokens extra
│       ├── embedders.ts           # Proveedores sin LLM (tfidf / @huggingface/transformers)
│       ├── embed_cli.ts           # Binario `mcp2-embed` (sync / query)
│       ├── hybrid_search.ts       # FTS5 BM25 + fallback semántico lazy + RRF
│       └── exporter.ts            # Exportación de memoria a .md/.yaml vía docs_engine
├── scripts/
│   ├── embed_sync.mjs             # Indexador batch de registros pendientes (tfidf / transformers)
│   └── embed_query.mjs            # Vectorizador puntual lazy para búsquedas semánticas
├── templates/                     # Plantillas Eta (.eta) para ADRs, README, workflows, compose...
├── skills/
│   └── mcp2-core/
│       └── SKILL.md               # MCP Skill (io.modelcontextprotocol/skills)
└── tests/
    ├── memory_kb.test.ts
    ├── yaml_patcher.test.ts
    ├── docs_engine.test.ts
    ├── embeddings_scripts.test.ts
    ├── bootstrap_harnesses.test.ts
    └── e2e_mcp.test.ts            # E2E real sobre stdio y streamable-http (2026-07-28)
```

---

## 9. Conectar como MCP en Claude, Cursor, Copilot, OpenCode, Windsurf...

### Opción rápida: instalar directamente desde GitHub (`npm` o `pnpm`, Node >= 22.5)

El repositorio incluye `dist/` compilado con saltos de línea LF para funcionar directamente en Windows, macOS y Linux sin paso manual de compilación:

```bash
# Con pnpm:
pnpm add -g github:adriancb2023/mcp2-core
# O ejecución puntual sin instalar globalmente:
pnpm dlx github:adriancb2023/mcp2-core --help

# Con npm / npx:
npm install -g github:adriancb2023/mcp2-core
npx -y github:adriancb2023/mcp2-core --help
```

### Desarrollo local, compilación y tests

```bash
npm install
npm test
npm link   # expone mcp2-core, mcp2-server, mcp2-init, mcp2-connect y mcp2-embed globalmente
```

*(Opcional: para habilitar embeddings neuronales locales en CPU sin LLM instala `npm install @huggingface/transformers`.)*

### Conexión automática global (1 comando)

Instala `mcp2-core` en la configuración global de los clientes detectados (sin fijar un único workspace, usando **MCP `roots`**, `workspace_root` o `cwd` de forma dinámica por proyecto):

```bash
# Detectar clientes instalados (Claude Desktop, Claude Code, Cursor, VS Code/Copilot, OpenCode, Windsurf, Cline, Roo)
mcp2-connect --scope global --harness auto

# O elegir clientes concretos:
mcp2-connect --scope global --harness claude-desktop,claude,cursor,copilot,opencode
```

### Diagnóstico (`--doctor`) y snippets listos para copiar (`--print-config`)

```bash
mcp2-connect --doctor
mcp2-connect --print-config
```

### Configuración por proyecto (`--scope project`)

Genera reglas, hooks (`.mjs` en Claude Code) y config local dentro de un repositorio específico:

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

- [x] **Fase 1 — Esqueleto MCP v2 + `memory_engine`:** `@modelcontextprotocol/server@2.4.0`, `node:sqlite` WAL + triggers FTS5, `knowledge_links` y `search`/`execute`.
- [x] **Fase 2 — `docs_engine` + `auto_capture` (YAML + Markdown):** `doc.create` (`.yaml`/`.yml`/`.md`), `md.section` (`.md` nativo o `.yaml` AST), `yaml.patch` (`yaml` AST preservando comentarios), validación Ajv y captura pasiva hacia SQLite.
- [x] **Fase 3 — Scripts de Embeddings sin LLM:** `scripts/embed_sync.mjs`, `scripts/embed_query.mjs`, proveedor `tfidf` / `@huggingface/transformers` y fusión híbrida RRF *lazy*.
- [x] **Fase 4 — Conectividad Universal MCP, `MCP Roots`, `Prompts`, npm & E2E:** Soporte multi-cliente (`claude-desktop`, `claude`, `cursor`, `vscode`/`copilot`, `opencode`, `windsurf`, `cline`, `roo`, `antigravity`), schemas compatibles sin `propertyNames`/`nullable`, `annotations`, `MCP roots` + modo global sin workspace (Claude Desktop), `--doctor` / `--print-config`, `/health` + Bearer token en `streamable-http`.
