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
   - Para el equipo de diseño/desarrollo: usa `design_system.configure`, `design_system.upsert`, `design_system.sync_mcp`, `design_system.export` (`design-system.yaml` / `.md`) y `design_system.import` (paquetes YAML, tokens Figma/W3C JSON, `.md` o HTTPS).
   - Para archivos del proyecto: usa `doc.create` (`adr`, `living-doc`, `unit-plan`, etc.), `md.section`, `yaml.patch` o `json.patch`.
   - **En repos AIDLC / Harness v2 (`aidlc-docs/`):** usa `living-doc` (`spec.md`, `product.md`, `design.md`, `architecture.md`) y `unit-plan` (`plan/<unit>.plan.md`), cubriendo `D16` con `design_system` RAG y `D6` (`known-errors`) en `code_knowledge` + `rules`. Respeta `blocked_paths` y nunca toques `.factory/**`, `journal.yaml`, `audit.yaml` ni `known-errors.md` por MCP.
4. **Protocolo obligatorio: Sistema de Diseño (`mcp2-core` + MCP de Figma):**
   - **A. Sincronizar desde Figma Desktop MCP (preferido por ahorro de tokens):** ejecuta `execute(ops=[{"op":"design_system.sync_mcp", "figma_url":"..."}])` para conectar directo a `http://127.0.0.1:3845/mcp` (sin volcar JSON gigante al chat). Si se repite más adelante sobre la misma URL/slug, re-sincroniza sin duplicar entradas.
   - **B. Modo Agente Puente (cuando usas Figma MCP remoto `https://mcp.figma.com/mcp` con OAuth):**
     1. Llama en el MCP de Figma a `get_variable_defs` (tokens/variables) y `get_design_context` (componentes/layout) del frame indicado.
     2. Normaliza cada pieza y guárdala en `mcp2-core` con `design_system.configure` + `design_system.upsert` agrupando por categoría (`color`, `typography`, `spacing`, `component`, `pattern`, `accessibility`, `guideline`).
     3. Incluye siempre `tokens`, reglas breves `dos`/`donts`, `tags` bilingües y `source_ref` con el enlace de Figma; **nunca** vuelques bloques JSX/HTML enormes sin filtrar ni valores hardcodeados inventados.
   - **C. Al programar UI (equipo Dev):** lee primero `memory://design-system` y luego consulta `search(target="design_system", query="...", detail_level="full", include_links=true)`. Respeta tokens exactos, enlaza decisiones o excepciones con `memory.link` (`dsx_*` ↔ `mem_*` / `gr_*`) y, si Diseño comparte archivo, usa `design_system.export` / `design_system.import` (`design-system.yaml`).
5. **Registra conocimiento, enlaces y reglas globales:**
   - Usa `memory.upsert`, `knowledge.record`, `memory.link` y `rule.upsert` con tags bilingües (ES/EN).
