# stress-analyst
Standalone AI stress analyst bot for aerospace structural analysis.

## Intelligence Layer
The backend intelligence layer now lives in [src/server/index.ts](/C:/Projects/stress-analyst/src/server/index.ts).

Exports include:
1. `retrieveRelevantAnalysisReferences()` for the markdown-backed RAG pipeline.
2. `STRESS_ANALYST_TOOL_DEFINITIONS` and `executeStressTool()` for buckling, bearing, shear, full-analysis, material-property, and margin-of-safety tools.
3. `runStressAnalystLoop()` for the agentic tool-use loop with `RELEVANT ANALYSIS REFERENCES` prompt injection and `flagged_for_review` escalation.

## Using it
Open https://stress-analyst.vercel.app, go to the workspace, and describe the part in plain words: geometry, material, how it's held, and the load. The first time on a device the page asks for the access code. Answers come back with margins of safety; an FEA run also returns its report.

## Deploying (Vercel)
`npm run vercel-build` (set as the build command in vercel.json) builds the page and the chat backend together into `.vercel/output`, so nothing else has to run for the site to answer. Set these in the Vercel project:
1. `OPENROUTER_API_KEY`, needed at build time too, to embed the reference library once per build.
2. `STRESS_ANALYST_ACCESS_CODE`: the code the page asks for. With none set, the chat endpoint refuses every request.
FEA runs on the user's own PC through the local solver (see `fea/README.md`), so nothing else is hosted. `FEA_SERVICE_URL` and `FEA_SERVICE_TOKEN` are only for a self-hosted FEA container.

## Environment
Set `OPENROUTER_API_KEY` before using the server-side intelligence layer.

Optional overrides:
1. `STRESS_ANALYST_CHAT_MODEL`
2. `STRESS_ANALYST_EMBEDDING_MODEL`
3. `OPENROUTER_HTTP_REFERER`
4. `OPENROUTER_APP_TITLE`
