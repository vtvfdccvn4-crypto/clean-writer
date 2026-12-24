# Architecture audit (snapshot)

Read-only architecture audit of Clear Writer, taken against `main` @ `c71e537` (2026-11-26/27).
These documents describe the codebase as it was at that commit; they are not updated as the code changes.

| Document | Contents |
| --- | --- |
| [DEEP_ARCHITECTURE_AUDIT.md](DEEP_ARCHITECTURE_AUDIT.md) | Full audit findings |
| [ARCHITECTURE_VERIFICATION_REPORT.md](ARCHITECTURE_VERIFICATION_REPORT.md) | Which audit claims were reproduced and which were not |
| [CURRENT_ARCHITECTURE_MAP.md](CURRENT_ARCHITECTURE_MAP.md) | Map of the modules as they stand |
| [CONTRACT_AND_TEST_MATRIX.md](CONTRACT_AND_TEST_MATRIX.md) | Module contracts and the tests that cover them |
| [ARCHITECTURE_DECISIONS.md](ARCHITECTURE_DECISIONS.md) | Decisions taken from the audit |
| [TARGET_ARCHITECTURE.md](TARGET_ARCHITECTURE.md) | Proposed target architecture |
| [MIGRATION_STRATEGY.md](MIGRATION_STRATEGY.md) | Phased migration plan |
| [MODULE_MIGRATION_MAP.md](MODULE_MIGRATION_MAP.md) | Module-by-module migration map |
| [TESTING_STRATEGY.md](TESTING_STRATEGY.md) | Testing strategy for the migration |

`experiments/` holds the scripts and recorded results behind the reproduced claims. They are standalone
`.cjs` files and are not run by `npm test`, the build, or the deploy workflow.
