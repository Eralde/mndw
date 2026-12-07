import std/unittest
import mndw/private/scopes

type TestState = ref object
  value: string

suite "backend resource scopes":
  test "scope exit runs cleanup and keeps state alive through the last callback":
    let scope = newScope()
    var events: seq[string]
    let state = TestState(value: "available")

    check scope.retain()
    scope.onClose(proc() = events.add "cleanup")
    scope.close()

    check scope.state == scopeClosing
    check state.value == "available"
    events.add "exit:" & state.value
    scope.release()

    check scope.state == scopeClosed
    check events == @["cleanup", "exit:available"]

  test "a closing scope rejects resources created after its end event":
    let scope = newScope()
    scope.close()

    check scope.state == scopeClosed
    check not scope.retain()

  test "cleanup registered after closure runs immediately":
    let scope = newScope()
    var cleaned = false
    scope.close()
    scope.onClose(proc() = cleaned = true)

    check cleaned
