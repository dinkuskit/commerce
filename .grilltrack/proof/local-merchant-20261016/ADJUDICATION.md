# Adjudication

- `required_fix`: initial CI changeset check rejected the PR because every PR
  requires a changeset. Added the repository-supported empty changeset for
  tests/docs-only work; no version bump or product change. Local changeset
  checker and public repository audit pass.
- Review transport: dry exact-tuple materialization validated the pushed tuple;
  live materialization failed to prepare the review host's bundle shelf (`ssh mkdir
  failed`). Effective routing and bounded strict probes classified LAN timeout
  and DNS failure from the origin. This is a technical review blocker, not a
  finding on the patch or permission to switch review hosts.
- Native ClawSweeper relay succeeded for the initial tuple; terminal review
  evidence is pending and must match the final current head. Relay delivery is
  not clearance. No terminal review findings are available to accept or reject.
- `human_gate`: merge remains with the maintainer after required exact-head
  CI, comprehensive OpenClaw and native ClawSweeper evidence. Local fixture PASS
  grants no hosted/provider, deploy, publish or merge authority.
