# Easy MCP browser manual prerelease .3

Source SHA: `62e1280a179eb5105a09fe19bd52d3ca0a8c1e0c`
Extension version: `0.1.3`

This is the reviewed exact-task/manual-only prerelease. The feed is disabled by default; browser draft insertion, automatic Send, production origins, and future-agent monitoring remain disabled.

Chrome: extract the Chrome ZIP, open chrome://extensions, enable Developer mode, and choose Load unpacked.

Firefox: extract the Firefox ZIP, open about:debugging#/runtime/this-firefox, choose Load Temporary Add-on, and select manifest.json. A signed add-on is required for persistent Firefox installation outside temporary development loading.

The extension has no bundled credentials. Local server provisioning and an observer token are separate, explicit, local-admin-only steps.

The bounded test runner writes TEST-RESULTS.md; unavailable optional capabilities are recorded there rather than silently omitted.

This prerelease supersedes neither the existing .1 nor .2 release nor any live installation until separately reviewed and approved.
