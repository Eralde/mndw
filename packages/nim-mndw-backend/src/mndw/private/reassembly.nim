const DefaultReassemblyBudget* = 4_194_304

type ReassemblyBudget* = ref object
  limit*: int
  used*: int

proc newReassemblyBudget*(limit = DefaultReassemblyBudget): ReassemblyBudget =
  if limit < 0:
    raise newException(ValueError, "reassembly budget cannot be negative")
  ReassemblyBudget(limit: limit)

proc reserve*(budget: ReassemblyBudget, bytes: int): bool =
  if budget.isNil or bytes < 0 or bytes > budget.limit - budget.used:
    return false
  budget.used += bytes
  true

proc release*(budget: ReassemblyBudget, bytes: int) =
  if budget.isNil or bytes <= 0:
    return
  if bytes > budget.used:
    raise newException(Defect, "reassembly budget released more bytes than it holds")
  budget.used -= bytes
