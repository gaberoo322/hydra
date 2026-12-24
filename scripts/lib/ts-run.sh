# ts-run.sh -- the ONE argv prefix shell scripts spawn TypeScript scripts with.
# Source it, then: "${HYDRA_TS_RUN[@]}" path/to/script.ts args...
# `node --experimental-strip-types` loads a script in ~0.2s where `npx tsx` costs
# ~0.95s; the Python twin is scripts/autopilot/ts_runner.py. A script that fails to
# load under strip-types (constructor parameter properties, enums) must stay off it.
HYDRA_TS_RUN=(node --experimental-strip-types --no-warnings)
