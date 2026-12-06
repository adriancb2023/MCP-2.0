---
name: mcp2-core
description: Token-saving YAML and Markdown workflow (.yaml/.yml and .md), Team Design System RAG, global rules, and cross-project SQLite FTS5 memory via mcp2-core.
---

# MCP 2.0 (`mcp2-core`) — Docs YAML+MD, Memoria y Design System RAG

**Regla base:** genera solo `.yaml`/`.yml`/`.md` en disco (`doc.create`, `md.section`, `yaml.patch`) y consulta siempre `compact` antes de expandir a `full`.

1. **Inicio en 1 paso:** usa `search(target="stage_bundle", stage, unit?, ui?, detail_level="compact")` (reemplaza 3-4 llamadas pre-spawn) o `memory://rules`, `memory://design-system` y `memory://stats`. Expande con `detail_level="full"` + `include_links=true` solo sobre hits necesarios.
2. **Lectura selectiva de docs:** usa `search(target="doc_outline", path, section?)` para inspeccionar secciones `##` y frontmatter antes de leer archivos completos.
3. **Docs y Harness (`aidlc-docs/`):** usa `doc.create`, `md.section` o `yaml.patch` (pasa `response_mode="ack"` en `execute` para recibir solo `{ ok, ops_count, paths, created_ids }`). Respeta `search(target="policy")` y nunca toques `.factory/**`, `journal.yaml`, `audit.yaml` ni `known-errors.md` por MCP.
4. **Figma MCP + Design System RAG:**
   - **Directo (`127.0.0.1:3845/mcp`):** `design_system.sync_mcp`. **Agente Puente:** `design_system.upsert` por categoría.
   - **UI Dev / Auditoría:** consulta `search(target="design_system", detail_level="full")` antes de estilizar y valida hex/tokens con `design_system.check` (read-only).
5. **Post-etapa / Caché:** registra `memory.upsert`/`supersede`, `knowledge.record` (usa `source_ref` + `ttl_days` para caché Cookbook/Context7; filtra con `max_age_days`/`include_stale`), `knowledge.bump`, `rule.upsert` y `memory.link`.
