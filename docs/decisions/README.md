# Decision records

One record per architectural decision, in the short form of [MADR 4](https://adr.github.io/madr/). The records start with the decisions of the single-owner sync spec, now replaced by the documents of what was built, [`docs/architecture/`](../architecture/README.md) ([0019](0019-document-the-implementation-not-the-spec.md)); a later decision of the same weight gets one too.

- **File names:** `NNNN-title.md`, numbered in the order the decisions were recorded, the title in lower-case words joined by hyphens. Copy [`0000-template.md`](0000-template.md) to start one. Records 0009 to 0012 hold the results of four investigations: one copy of each shared package, game-log replay on the server, the desktop outbox's storage and the device cursor.
- **Status:** `proposed` (written, not yet taken), `accepted`, `rejected` (the owner decided against it), `superseded by NNNN` (a later record replaces it), or `overtaken by <commit>` (work on `main` settled it before it was built as planned).
- **When:** an open decision gets its record when the owner takes it, in the same change that puts the answer into the code and its document. A record is not rewritten to change the decision: a new record supersedes it.
- **Links:** each record links the document that describes the part it decides (`docs/architecture/` for how the server, the clients and the desktop work together); the record gives the outcome and its consequences, not the full argument. Records 0001 to 0018 were written against the spec; where it had no counterpart in `docs/architecture/` they name it without a link, and it is in git history (`git log -- docs/specs/single-owner-sync`).

| Record                                                   | Decision                                                                              | Status                |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------- |
| [0001](0001-server-processes-game-log-lines.md)          | The server processes game-log lines itself                                            | accepted              |
| [0002](0002-catch-up-quietly.md)                         | A client away for more than a minute catches up quietly                               | accepted              |
| [0003](0003-typescript-for-fork-modules.md)              | TypeScript for new fork modules                                                       | overtaken by 3aaee292 |
| [0004](0004-workspace-package-and-shared-folder.md)      | `server` is a workspace package; a `shared/` folder                                   | accepted              |
| [0005](0005-old-print-clean-up-on-the-server.md)         | The old-print clean-up runs on the server only                                        | accepted              |
| [0006](0006-database-worker-first.md)                    | The database worker is built first                                                    | accepted              |
| [0007](0007-commit-the-spec-folder.md)                   | When the spec folder is committed                                                     | superseded by 0019    |
| [0008](0008-keep-the-chosen-plan.md)                     | The chosen plan is kept over the smaller one                                          | accepted              |
| [0009](0009-one-copy-of-shared-packages.md)              | One copy of each shared package                                                       | proposed              |
| [0010](0010-server-game-log-replay.md)                   | The server writes game-log rows from the desktop's lines                              | proposed              |
| [0011](0011-device-cursor-as-log-position.md)            | The desktop reader's cursor is a position in the log file                             | rejected              |
| [0012](0012-desktop-outbox-storage.md)                   | The desktop outbox lives in append-only files under VRCX's data folder                | accepted              |
| [0013](0013-bound-parameters-for-database-rpc.md)        | Bound parameters for the `db` target's value sites                                    | accepted              |
| [0014](0014-rpc-route-findings-are-defence-in-depth.md)  | The reviewed RPC routes are low severity, fixed in order                              | accepted              |
| [0015](0015-upstream-transactions-as-savepoints.md)      | Upstream transactions run as savepoints in one user write                             | proposed              |
| [0016](0016-resync-keeps-desktop-instance-state.md)      | The resync keeps a running game's instance state                                      | proposed              |
| [0017](0017-settings-key-table.md)                       | Settings are applied from committed config writes                                     | proposed              |
| [0018](0018-temporary-auto-accept-list-on-the-server.md) | The server keeps the temporary auto-accept list for a configurable number of hours    | accepted              |
| [0019](0019-document-the-implementation-not-the-spec.md) | How the app works is documented as built; the sync spec and plans are removed         | accepted              |
| [0020](0020-home-assistant-presence.md)                  | Home Assistant follows the owner's presence through an integration in this repository | accepted              |
| [0021](0021-status-changes-through-external-api.md)      | The external API may change the account's status, and nothing else                    | accepted              |
