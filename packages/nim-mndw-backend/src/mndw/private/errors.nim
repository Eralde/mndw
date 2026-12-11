type
  ProtocolError* = object of CatchableError
  HostErrorCode* = enum
    hcBadRequest, hcUnsupported, hcNotPermitted, hcNotFound, hcPermission, hcLimit,
    hcOutputLimit, hcTimeout, hcCanceled, hcClosed, hcBusy, hcTargetUnreachable, hcInternal
  HostError* = object of CatchableError
    code*: HostErrorCode

proc hostErrorCodeName*(code: HostErrorCode): string =
  case code
  of hcBadRequest: "bad_request"
  of hcUnsupported: "unsupported"
  of hcNotPermitted: "not_permitted"
  of hcNotFound: "not_found"
  of hcPermission: "permission"
  of hcLimit: "limit"
  of hcOutputLimit: "output_limit"
  of hcTimeout: "timeout"
  of hcCanceled: "canceled"
  of hcClosed: "closed"
  of hcBusy: "busy"
  of hcTargetUnreachable: "target_unreachable"
  of hcInternal: "internal"

proc parseHostErrorCode*(value: string): HostErrorCode =
  for code in HostErrorCode:
    if hostErrorCodeName(code) == value:
      return code
  hcInternal
