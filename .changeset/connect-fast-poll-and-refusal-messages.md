---
"@dinkuskit/commerce": patch
---

Poll immediately on the first Settings page load after starting a DinkusKit Connect flow so fast approvals (under 5 seconds) complete on return instead of waiting on a pending screen, while keeping poll-interval throttling for subsequent still-pending loads. Show actionable messages for known DinkusKit.com connect-start and pass refusal codes while falling back safely on unrecognized codes.
