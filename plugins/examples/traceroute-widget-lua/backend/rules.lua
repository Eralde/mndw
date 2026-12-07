-- The line parser, the host-name rule and the incoming-message rule of the traceroute backend.
-- Character classes are written out: %d, %w and %s depend on the C locale in reference Lua, and the rule must
-- mean the same bytes in every Lua.

local null = require("mndw").json.null

local rules = {}

local GROUP = "[0-9][0-9]?[0-9]?"
-- Four groups of one to three digits, without a range check: the program prints 999.1.1.1 as an address too.
local ADDRESS = "^" .. GROUP .. "%." .. GROUP .. "%." .. GROUP .. "%." .. GROUP .. "$"
-- The ASCII whitespace of Go's strings.Fields.
local TOKEN = "[^ \t\n\v\f\r]+"

local function is_decimal(token)
  return token:find("^[0-9]+$") ~= nil
end

-- Digits with an optional fraction. tonumber alone would take hex, exponents, nan and inf.
local function is_number(token)
  return is_decimal(token) or token:find("^[0-9]+%.[0-9]+$") ~= nil
end

-- One complete output line to {ttl = n, probes = {...}}, or nil when the line gives no probes.
function rules.parse_line(line)
  local tokens = {}

  for token in line:gmatch(TOKEN) do
    tokens[#tokens + 1] = token
  end

  -- tonumber of a dotless token is a 64-bit integer parse, so an overflowing ttl is nil, as Go's Atoi refuses it.
  local ttl = tokens[1] and is_decimal(tokens[1]) and tonumber(tokens[1])

  if not ttl then
    return nil
  end

  local probes = {}
  local address = nil
  local index = 2

  while index <= #tokens do
    local token = tokens[index]

    if token == "*" then
      probes[#probes + 1] = {timeout = true}
    elseif token:find(ADDRESS) then
      address = token
    elseif is_number(token) and tokens[index + 1] == "ms" then
      index = index + 1
      local rtt = tonumber(token)

      -- A time before any address belongs to no probe of this hop.
      if address and rtt then
        probes[#probes + 1] = {address = address, rttMs = rtt}
      end
    end

    index = index + 1
  end

  if #probes == 0 then
    return nil
  end

  return {ttl = ttl, probes = probes}
end

local function valid_label(label)
  return #label <= 63 and label:find("^[A-Za-z0-9%-]+$") ~= nil and label:sub(1, 1) ~= "-"
    and label:sub(-1) ~= "-"
end

-- Labels of letters, digits and "-" joined by dots, an optional dot at the end, 1 to 253 bytes.
function rules.valid_host(host)
  if type(host) ~= "string" or #host == 0 or #host > 253 then
    return false
  end

  local name = host:sub(-1) == "." and host:sub(1, -2) or host

  if name == "" then
    return false
  end

  for label in (name .. "."):gmatch("([^.]*)%.") do
    if not valid_label(label) then
      return false
    end
  end

  return true
end

-- A decoded message to {type = "stop"}, {type = "start", host = s, maxHops = n}, or nil when it is refused.
function rules.read_request(message)
  if type(message) ~= "table" or message == null then
    return nil
  end

  if message.type == "stop" then
    return {type = "stop"}
  end

  if message.type ~= "start" or not rules.valid_host(message.host) then
    return nil
  end

  local max_hops = message.maxHops

  if max_hops == nil or max_hops == null then
    max_hops = 30
  elseif type(max_hops) ~= "number" or max_hops < 1 or max_hops > 30 or max_hops ~= math.floor(max_hops) then
    return nil
  end

  return {type = "start", host = message.host, maxHops = max_hops}
end

return rules
