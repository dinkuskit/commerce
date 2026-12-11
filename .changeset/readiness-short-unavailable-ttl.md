---
"@dinkuskit/commerce": patch
---

Shorten the negative `unavailable` cache TTL on `checkout/guest/readiness` from 15 minutes to 60 seconds so stores recover within one minute after finishing Stripe onboarding even when checkout settings revisions do not change. Positive `supported` readiness results stay cached for 15 minutes, the 60-second global cooldown and 300/day rolling attempt budget stay intact, and pressing **Get checkout settings** in Commerce settings invalidates cached readiness without resetting quota.
