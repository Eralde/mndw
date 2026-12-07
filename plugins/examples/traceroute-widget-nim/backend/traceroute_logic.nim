import std/[options, strutils]

type
  Probe* = object
    address*: string
    rttMs*: Option[float64]
    timeout*: bool
  Hop* = object
    ttl*: int
    probes*: seq[Probe]

proc isDecimal(value: string): bool =
  if value.len == 0:
    return false
  for character in value:
    if character < '0' or character > '9':
      return false
  true

proc isPlainNumber(value: string): bool =
  let point = value.find('.')
  if point < 0:
    return isDecimal(value)
  if point == 0 or point == value.high or value.find('.', point + 1) >= 0:
    return false
  isDecimal(value[0 ..< point]) and isDecimal(value[point + 1 .. ^1])

proc isIpv4Token(value: string): bool =
  let groups = value.split('.')
  if groups.len != 4:
    return false
  for group in groups:
    if group.len > 3 or not isDecimal(group):
      return false
  true

proc parseLine*(line: string): Option[Hop] =
  let fields = line.splitWhitespace()
  if fields.len == 0 or not isDecimal(fields[0]):
    return none(Hop)

  var ttl: int
  try:
    ttl = parseInt(fields[0])
  except ValueError:
    return none(Hop)

  var hop = Hop(ttl: ttl, probes: @[])
  var address = ""
  var index = 1
  while index < fields.len:
    let token = fields[index]
    if token == "*":
      hop.probes.add(Probe(timeout: true, rttMs: none(float64)))
    elif isIpv4Token(token):
      address = token
    elif isPlainNumber(token) and index + 1 < fields.len and fields[index + 1] == "ms":
      inc index
      if address.len > 0:
        hop.probes.add(Probe(address: address, rttMs: some(parseFloat(token)), timeout: false))
    inc index

  if hop.probes.len == 0:
    return none(Hop)
  some(hop)

proc validHost*(host: string): bool =
  if host.len == 0 or host.len > 253:
    return false
  let name = if host.endsWith('.'): host[0 ..< host.high] else: host
  if name.len == 0:
    return false
  for label in name.split('.'):
    if label.len == 0 or label.len > 63 or label[0] == '-' or label[^1] == '-':
      return false
    for character in label:
      if not (character == '-' or (character >= '0' and character <= '9') or
          (character >= 'A' and character <= 'Z') or (character >= 'a' and character <= 'z')):
        return false
  true
