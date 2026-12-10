# Contract tests

A contract test compares something the fork relies on with what upstream's code does now. Upstream drift then fails a test at the next sync, rather than a user's server. The list of them, with what each compares and the drift it catches, is in [Contract tests](../../../docs/architecture/testing.md#contract-tests); add a row there with a new one.

**Every one fails closed.** A scan that finds nothing fails, and so does one that cannot find the file, function or `case` labels it reads. Each helper in `scan.ts` that returns a list is used through `expectFound`, and each check in `boot-checks.ts` throws on an empty input. Scans of upstream source use a parser (`typescript` here, `acorn` for a built bundle), not regular expressions.

The two boot tests run in `pnpm run test:integration`; the rest in `pnpm run test:server`.
