import Lake
open Lake DSL

package «engram-core» where
  name := "engram-core"
  version := "0.1.0"

require mathlib from git
  "https://github.com/leanprover-community/mathlib4" @ "v4.14.0"

lean_lib «ENGRAMCore» where
  roots := #[`ENGRAMCore]
