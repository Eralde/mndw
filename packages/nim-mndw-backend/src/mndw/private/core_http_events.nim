import ./[core, frame]

type CoreHttpEventRoute* = enum
  coreHttpRequestRoute
  deferredCoreEventRoute

proc coreHttpEventRoute*(event: CoreEvent): CoreHttpEventRoute =
  case event.kind
  of CoreEventHttpRequest:
    return coreHttpRequestRoute
  of CoreEventCallResult, CoreEventTimer:
    return deferredCoreEventRoute
  else:
    raise newException(ProtocolError, "mndw core dispatched an unexpected event while receiving an HTTP request")
