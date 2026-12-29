# EPScheduler Documentation

English | [简体中文](README.zh-CN.md)

This folder is the reference documentation for EPScheduler. Newcomers can
start with the [project README](../README.md) and the
[getting-started guide](getting-started.md); operators, plugin authors and
contributors can jump directly to the paths below.

## Reading paths

- **Try it out:** [README quick start](../README.md#quick-start) → [Getting started](getting-started.md) → [General node pack](../plugins/general/README.md).
- **Run it for a team:** [Deployment and configuration](deployment.md) → [Security](../SECURITY.md) → [Job-scoped resources](job-resources.md).
- **Build plugins:** [Plugin specification](plugin-spec.md) → [Plugin authoring toolkit](../packages/plugin-tooling/README.md) → [Examples](../examples/README.md).
- **Contribute to the core:** [Architecture](architecture.md) → [HTTP API contract](api-contract.md) → [Testing](../tests/README.md) → [Contributing](../CONTRIBUTING.md).
- **Upgrade a legacy deployment:** [Migration guide](migration.md) → [Job-scoped resources](job-resources.md).

## Guides

| Document | What it answers |
|---|---|
| [Getting started](getting-started.md) | What are jobs, nodes, revisions and runs? How do I build and publish a first workflow, and how do test runs differ from real runs? |
| [Deployment and configuration](deployment.md) | How do I run EPScheduler safely on one server, which environment variables exist, what must be backed up, and how do plugins and secrets work in production? |

## Reference

| Document | What it answers |
|---|---|
| [Architecture](architecture.md) | How are the kernel, built-in plugins, persistence, execution, trust model and deployment organized? |
| [HTTP API contract](api-contract.md) | Which endpoints, request/response shapes, error codes, authentication rules, events and plugin extensions exist? |
| [Job-scoped resources](job-resources.md) | How do job files, revision snapshots, `job://` references, limits, migration and execution semantics work? |
| [Plugin specification](plugin-spec.md) | How is a plugin repository, manifest, release index, runtime contract and installation flow defined? |
| [Migration guide](migration.md) | How do legacy YAML exports, run history and schema upgrades map to version 1? |
| [Web design system](../apps/web/DESIGN.md) | Which visual, interaction and accessibility rules do console pages follow? |

## Related references

- [General node pack](../plugins/general/README.md) — configuration, outputs, test-channel behavior and runtime environments for the built-in general nodes.
- [Plugin authoring toolkit](../packages/plugin-tooling/README.md) — manifest validation, packing, author test helpers and CLI commands.
- [Examples](../examples/README.md) — single-package and multi-package plugin repository templates.
- [Testing](../tests/README.md) — independent test suites, environment variables and browser E2E runs.
- [Brand assets](../brand/README.md) — logo variants, palette and usage rules.
- [Contributing](../CONTRIBUTING.md) and [Security](../SECURITY.md) — development workflow, trust model and vulnerability reporting.

The console UI is currently Simplified Chinese; the API, CLI help and these
documents are bilingual (English and Simplified Chinese).
