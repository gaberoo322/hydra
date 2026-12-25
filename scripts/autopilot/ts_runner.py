"""ts_runner.py -- the ONE argv prefix Python spawns TypeScript scripts with.

`node --experimental-strip-types` loads a script in ~0.2s where `npx tsx` costs
~0.95s wall, which dominates the serial test pool on a CPU-saturated host. The
shell twin is scripts/lib/ts-run.sh. A script that fails to load under strip-types
(constructor parameter properties, enums, extensionless imports) must stay off
this prefix. Stdlib only; a leaf module.
"""

from __future__ import annotations

TS_RUNNER: list[str] = ["node", "--experimental-strip-types", "--no-warnings"]
