---
status: accepted
date: 2026-12-10
decision-makers: owner
---

# How the app works is documented as built, and the single-owner sync spec and plans are removed

## Context and Problem Statement

The single-owner sync was designed in a spec of fourteen documents and three appendices, and built from seven phase plans, all in `docs/specs/single-owner-sync/`. The spec was written before the code, and many details changed while it was built: some rules were dropped, some limits moved, some scenarios settled differently. With the work implemented, the folder describes a design and a delivery sequence, not the system that runs. Should it be kept beside the code, or replaced by documentation of what was built?

## Considered Options

- Keep the spec and plans, and correct them to match the code.
- Keep them as they are, marked historical, and add documentation of the implementation beside them.
- Replace them with documentation of the implementation as built, and remove the folder.

## Decision Outcome

Chosen option: replace them with documentation of how the app works now, in `docs/architecture/`, because documentation of what exists is what a reader needs to understand and change the system, and two descriptions of one system drift apart. Decided in person by the owner on 10 December 2026.

The documents in [`docs/architecture/`](../architecture/README.md) describe each part in the present tense, with the code that implements it and the tests that guard it, and give the lasting reasons for the design. What the spec and plans held besides was carried over or dropped:

- lasting rationale into `docs/architecture/`;
- open limitations into [`docs/known-limitations.md`](../known-limitations.md);
- the checks still owed after release (real account, desktop builds, by hand) into [`docs/release.md`](../release.md);
- history, review findings and the delivery sequence were dropped. Git keeps them: `git log -- docs/specs/single-owner-sync`.

This supersedes [0007](0007-commit-the-spec-folder.md), which set when the spec folder was committed: it is no longer kept. Records 0001 to 0018 cite the spec's sections; their links now point to the `docs/architecture/` document on the same subject, and a reference with no such document (the delivery plan, the reviews) names the spec without a link.

### Consequences

- Good, because there is one description of the system, and it is of the code.
- Good, because a change to one part updates that part's document, not a spec section and a plan.
- Bad, because the reasoning behind rejected alternatives and the review trail are only in git history.
