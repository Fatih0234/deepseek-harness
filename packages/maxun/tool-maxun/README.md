# `@deepseek-ai/dsh-tool-maxun`

Host-side semantic Maxun Recorder Draft integration. The plugin registers opaque-ID tools for:

- draft discovery;
- list-candidate selection;
- semantic field include/exclude/rename;
- preview and current-/multi-page validation;
- deterministic native robot compilation; and
- normal persisted-robot execution;
- explicit durable draft/browser ownership claims; and
- reconnectable browser health with degraded gone-browser state.

It reads `MAXUN_BASE_URL` and `MAXUN_API_KEY` from the Harness process environment. The API key never appears in model arguments or tool results. Selectors and browser state remain Maxun-owned; the model receives only candidate metadata, samples, diagnostics, and opaque IDs.

The Goal 1 `/sdk/robots/list` endpoint remains available as a compatibility POC seam, but normal Goal 2 construction uses `/sdk/recorder/drafts` and does not require the hidden Maxun-side one-shot LLM path.

Goal 3 adds `maxun/correlation` whole-state session events and a `maxun` projection. The ownership tools are `maxun_claim_resource`, `maxun_release_resource`, `maxun_create_browser_session`, `maxun_get_browser_session`, and `maxun_release_browser_session`; they require a durable Harness session and persist only IDs, lifecycle summaries, validation/error summaries, and owner epochs. rrweb, mouse, DOM, screenshots, cookies, selectors, and raw page payloads are never appended to the session correlation event.

Goal 4 is complete as a separate read-only browser-side UI implementation in `@deepseek-ai/dsh-client-ui-maxun`. This host plugin remains responsible for API-key HTTP and compact lifecycle correlation; the browser details view uses a claim-bound short-lived stream capability and screenshot route, never the API key or model-facing tool results. Goal 5 control is implemented behind a separate server-side Maxun control lease, control epoch, and short-lived capability. Agent tools cannot submit free-form text; the human UI path handles assist actions and returns control through a fresh observation barrier. See the workspace `docs/GOAL5_READINESS.md`, `.local/evidence/goal5-live.json`, and `.local/evidence/goal4-web-acceptance.json`.
