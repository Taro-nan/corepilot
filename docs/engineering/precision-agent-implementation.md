# Precision Agent implementation

The precision comparison workbench reuses the existing project inspection, testing asset, validation generation, TestingService, Runner and model analysis paths.

## Added orchestration

- `PrecisionAgentService` builds a durable API inventory from `RepositoryInspector`, uploaded `TestingAssetService` files, headers and available binary symbols.
- Cross-library mappings are persisted with evidence, semantic review state and explicit human confirmation.
- Confirmed mappings can create one unified testing task per selected library package through the existing `TestingService` and Runner lifecycle.
- Batch reports aggregate task status, correctness summaries and the existing model analysis; the report is available from the precision-agent batch endpoint and the testing result page.

## HTTP paths

- `POST /v1/precision-agent/projects/:project_id/inventory`
- `GET /v1/precision-agent/projects/:project_id/inventory`
- `GET /v1/precision-agent/projects/:project_id/mappings`
- `POST /v1/precision-agent/projects/:project_id/mappings/:mapping_id/confirm`
- `POST /v1/precision-agent/batches`
- `GET /v1/precision-agent/projects/:project_id/batches/:batch_id`

The API inventory is evidence, not qualification. A symbol or matching name does not prove semantic equivalence. The mapping must be confirmed before a batch is created. Reports preserve unknown and failed tasks and do not create performance evidence, approval or delivery decisions.
