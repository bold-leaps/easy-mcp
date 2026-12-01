# Easy MCP browser manual milestone

Source SHA: `0fc25d729c2d52190532d1dcacc1ad40ece92fdc`

This package is the reviewed exact-task/manual-only browser milestone. The feed is disabled by default; browser draft insertion, automatic Send, production origins, and future-agent monitoring remain disabled.

Chrome: extract the ZIP, open chrome://extensions, enable Developer mode, and choose Load unpacked.

Firefox: extract the ZIP, open about:debugging#/runtime/this-firefox, choose Load Temporary Add-on, and select manifest.json. A signed add-on is required for persistent Firefox installation outside temporary development loading.

The extension has no bundled credentials. Local server provisioning and an observer token are separate, explicit, local-admin-only steps.

The bounded test runner writes TEST-RESULTS.md; unavailable optional capabilities are recorded there rather than silently omitted.

The packaging workflow is manual-dispatch only and is not runnable until this
workflow exists on the fork's default branch. It checks out its immutable
workflow commit and packages only the approved source SHA recorded above; do
not dispatch it from an unreviewed branch or arbitrary ref.
