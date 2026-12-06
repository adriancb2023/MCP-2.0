---
name: mcp2-core
description: Token-saving YAML and Markdown workflow (.yaml/.yml and .md), Team Design System RAG, global rules, and cross-project SQLite FTS5 memory via mcp2-core.
---

# MCP 2.0 (`mcp2-core`) — Docs YAML+MD, Memoria y Design System RAG

**Regla base:** genera solo `.yaml`/`.yml`/`.md` en disco (`doc.create`, `md.section`, `yaml.patch`) y consulta siempre `compact` antes de expandir a `full`.

1. **Inicio en 1 paso:** lee `memory://rules`, `memory://design-system` (si hay UI) o `search(target="all", detail_level="compact", limit=5)`. Usa `detail_level="full"` + `include_links=true` solo sobre hits necesarios.
2. **Docs y Harness (`aidlc-docs/`):** usa `doc.create` (`living-doc`, `unit-plan`, `adr`), `md.section` o `yaml.patch`. Respeta `search(target="policy")` y nunca toques `.factory/**`, `journal.yaml`, `audit.yaml` ni `known-errors.md` por MCP.
3. **Figma MCP + Design System RAG:**
   - **Directo (Desktop `127.0.0.1:3845/mcp`):** `design_system.sync_mcp` (ahorra tokens sin pasar JSON por el chat).
   - **Agente Puente (Figma remoto OAuth):** llama `get_variable_defs` + `get_design_context` y guarda chunks limpios por categoría (`color`, `typography`, `spacing`, `component`, `accessibility`) vía `design_system.upsert` (`tokens`, `dos`/`donts`, `source_ref`).
   - **UI Dev:** consulta `search(target="design_system", detail_level="full")` antes de estilizar; prohíbe valores inventados.
4. **Post-etapa / `known-errors`:** registra `memory.upsert`/`supersede`, `knowledge.record`/`bump`, `rule.upsert` y `memory.link` (`caused_by`, `solved_by`, `enforced_by`) con tags ES/EN.
