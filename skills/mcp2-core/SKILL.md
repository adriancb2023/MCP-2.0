---
name: mcp2-core
description: Token-saving YAML and Markdown workflow (.yaml/.yml and .md), Team Design System RAG, global rules, and cross-project SQLite FTS5 memory via mcp2-core.
---

# MCP 2.0 Core Skill (`mcp2-core`) — Docs, Memoria y RAG de Sistema de Diseño

**Regla fundamental:** `mcp2-core` genera **únicamente `.yaml`/`.yml` y `.md` en disco** y actúa como RAG local para memoria del proyecto, conocimiento técnico y el **Sistema de Diseño del equipo**.

1. **Descubre esquema, reglas globales, diseño y política en 1 paso:**
   - Consulta `search(target="schema")` o `memory://schema` para tablas, `kinds` y `knowledge_links`.
   - Lee `memory://rules` o `search(target="rules")` para **reglas generales independientes de proyecto**.
   - Lee `memory://design-system` o consulta `search(target="design_system", query="...", detail_level="full")` como **RAG del Sistema de Diseño** antes de diseñar/programar UI (colores, tipografía, botones, formularios, accesibilidad).
   - Consulta `search(target="policy")` para ver qué extensiones (`.yaml`, `.yml`, `.md`) y rutas aplican.
2. **Consulta memoria y relaciones antes de investigar a ciegas:**
   - Lee `memory://index` o ejecuta `search(target="all", detail_level="compact", limit=5)`.
   - Usa `detail_level="full"` o `include_links=true` para seguir `caused_by`, `solved_by`, `supersedes`, `enforced_by`.
3. **Crea, sincroniza desde Figma, parchea y comparte el Sistema de Diseño o docs:**
   - Para el equipo de diseño/desarrollo: usa `design_system.configure`, `design_system.upsert`, `design_system.sync_mcp` (cosecha directo desde Figma Desktop MCP `http://127.0.0.1:3845/mcp`), `design_system.export` (`design-system.yaml` / `.md`) y `design_system.import` (paquetes YAML, tokens Figma/W3C JSON, `.md` o HTTPS). Si el cliente ya tiene conectado el MCP remoto de Figma (OAuth), lee `get_variable_defs` / `get_design_context` y guarda los chunks en `mcp2-core`.
   - Para archivos del proyecto: usa `doc.create`, `md.section`, `yaml.patch` o `json.patch`.
4. **Registra conocimiento, enlaces y reglas globales:**
   - Usa `memory.upsert`, `knowledge.record`, `memory.link` y `rule.upsert` con tags bilingües (ES/EN).
