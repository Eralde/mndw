import std/asyncdispatch
import mndw/backend

proc sendTestNotice(events: EventsService): Future[bool] {.async.} =
  try:
    await events.publish(NoticeSpec(
      key: "test",
      level: "info",
      text: "Test notice from the plugin",
      texts: @[("ru", "Проверочное сообщение от плагина")],
    ))
    return true
  except HostError as error:
    stderr.writeLine("notice failed (" & hostErrorCodeName(error.code) & "): " & error.msg)
    return false
