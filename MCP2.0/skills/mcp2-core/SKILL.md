---
name: mcp2-core
description: Token-saving workflow for creating/editing .md, .yaml, .json files and querying/recording cross-project memory and code knowledge via mcp2-core.
---

# MCP 2.0 Core Skill (`mcp2-core`)

Sigue estas 4 reglas para ahorrar tokens y evitar repetir errores entre proyectos:

1. **Onboarding en primera interacción:**
   - Si `search` o `execute` devuelve `onboarding.needs_setup = true`, pregunta brevemente al usuario las decisiones sugeridas (dónde guardar los archivos, qué extensiones delegar y si activar auto-captura) y guárdalas con `execute(ops=[{"op": "workspace.configure", ...}])`.
2. **Consulta memoria antes de investigar a ciegas:**
   - Al abrir un proyecto nuevo o iniciar una tarea, lee `memory://index` o ejecuta `search(target="memory", project_id=..., limit=5)`.
   - Ante cualquier fallo de tests, linter, build o duda arquitectónica, llama primero a `search(target="code_knowledge", query=..., language=...)`.
2. **Delega `.md`, `.yaml`/`.yml` y `.json` al MCP (`execute`):**
   - Para crear documentación estándar (`README.md`, `ADR`, `AGENTS.md`, workflows CI, `docker-compose.yml`), consulta `templates://catalog` y usa `execute(ops=[{"op": "doc.create", ...}])`.
   - Para modificar archivos existentes, usa `yaml.patch`, `md.section` o `json.patch` en lugar de leer y reescribir el archivo entero.
3. **Agrupa operaciones en lotes (`ops[]`):**
   - Combina múltiples ediciones y registros de memoria en una sola llamada `execute(ops=[...])`.
4. **Registra aprendizajes verificados con tags bilingües:**
   - Cuando resuelvas un error o tomes una decisión de negocio/arquitectura, guárdala con `memory.upsert` / `memory.supersede` / `knowledge.record` incluyendo tags en español e inglés y el comando `verified_with`.
