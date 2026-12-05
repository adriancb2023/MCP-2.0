---
name: mcp2-core
description: Token-saving YAML and Markdown workflow (.yaml/.yml and .md; .json/.mdc -> .yaml), global rules, and cross-project SQLite FTS5 memory via mcp2-core.
---

# MCP 2.0 Core Skill (`mcp2-core`) — Salida Exclusiva YAML y Markdown

**Regla fundamental:** `mcp2-core` genera **únicamente `.yaml`/`.yml` y `.md` en disco**. Los `.md` se conservan como Markdown (ideales para documentación narrativa y AIDLC) y los `.yaml`/`.yml` como YAML (ideales para plantillas, configuraciones y parches AST incrementales); si envías `.json` o `.mdc` (fuera de `blocked_paths`), se convierten automáticamente a `.yaml`.

1. **Descubre esquema, reglas globales y política en 1 paso:**
   - Consulta `search(target="schema")` o `memory://schema` para tablas, `kinds` y relaciones (`knowledge_links`).
   - Lee `memory://rules` o `search(target="rules")` para tus **reglas generales independientes de proyecto**.
   - Consulta `search(target="policy")` para ver qué extensiones (`.yaml`, `.yml`, `.md`) y rutas (`allowed_paths` / `blocked_paths`) aplican.
   - Si devuelve `onboarding.needs_setup = true`, pregunta brevemente `docs_dir`, qué extensiones delegar y `auto_capture`, y guarda con `workspace.configure(sync_rules: true)`.
2. **Consulta memoria y relaciones antes de investigar a ciegas:**
   - Lee `memory://index` o ejecuta `search(target="all", detail_level="compact", limit=5)`.
   - Usa `detail_level="full"` o `include_links=true` para seguir `caused_by`, `solved_by`, `supersedes`, `enforced_by`.
3. **Crea y parchea documentos (solo `.yaml`/`.yml` y `.md`):**
   - Usa `doc.create` (plantillas `.yaml` o `.md`, o `content`), `md.section` (`.md` mantiene Markdown; `.yaml`/`.yml` parchea sección YAML), `yaml.patch` (AST con comentarios) o `json.patch` (`.json` $\rightarrow$ `.yaml`), con auto-captura hacia SQLite.
4. **Registra conocimiento, enlaces y reglas globales:**
   - Usa `memory.upsert`, `knowledge.record`, `memory.link` y `rule.upsert` con tags bilingües (ES/EN).
