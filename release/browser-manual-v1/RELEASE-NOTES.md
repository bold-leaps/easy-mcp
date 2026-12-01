# Easy MCP browser manual milestone

Source SHA: `a0da47f3da5f95c132200aad5082c538bbf4fcf7`

This package is the reviewed exact-task/manual-only browser milestone. The feed is disabled by default; browser draft insertion, automatic Send, production origins, and future-agent monitoring remain disabled.

Chrome: extract the ZIP, open chrome://extensions, enable Developer mode, and choose Load unpacked.

Firefox: extract the ZIP, open about:debugging#/runtime/this-firefox, choose Load Temporary Add-on, and select manifest.json. A signed add-on is required for persistent Firefox installation outside temporary development loading.

The extension has no bundled credentials. Local server provisioning and an observer token are separate, explicit, local-admin-only steps.

The bounded test runner writes TEST-RESULTS.md; unavailable optional capabilities are recorded there rather than silently omitted.
