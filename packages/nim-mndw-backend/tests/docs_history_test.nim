import std/[asyncdispatch, json, options, times]
import mndw/backend

proc writeSample*(backend: Backend, rttMs: Option[float]) {.async.} =
  ## Writes one sample of "wan". With no answer from the host, up is 0 and rtt is JSON null: no value, not zero.
  let up = if rttMs.isSome: 1 else: 0
  let rtt = if rttMs.isSome: %rttMs.get else: newJNull()

  await backend.history().writeSamples("wan", %*[{"values": {"up": up, "rtt": rtt}}])

proc writeEvent*(backend: Backend, up: bool) {.async.} =
  ## Writes "down" or "up" to "outages" when the state changes.
  await backend.history().writeEvent("outages", %*{"type": (if up: "up" else: "down")})

proc minutesDown*(backend: Backend): Future[int] {.async.} =
  ## Counts the minutes of the last hour in which at least one probe failed.
  let nowMs = getTime().toUnix * 1000
  let answer = await backend.history().query("wan", HistoryQuery(
    fromMs: some(nowMs - 3_600_000), toMs: some(nowMs), step: some("1m"), fields: @["up"],
  ))

  # A bucket with no samples has null here; it is not a number, so it is not counted.
  for avg in answer{"keys", "", "up", "avg"}.getElems():
    if avg.kind in {JInt, JFloat} and avg.getFloat() < 1.0:
      inc result
