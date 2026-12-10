-- The traceroute backend in Lua: runs `traceroute`, parses its output line by line and streams the hops over a
-- WebSocket. The host owns the cleanup: a run belongs to its connection, so closing the socket stops the program,
-- and the run's timeout is the process's own.
local mndw = require("mndw")
local json = mndw.json
local rules = require("rules")

local MAX_RUNS = 2

local function fail_argument(message)
  error(message, 0)
end

local function whole_seconds(value, name)
  local seconds = value and value:find("^[0-9]+$") and tonumber(value)

  if not seconds or seconds <= 0 or seconds >= 9223372037 then
    fail_argument(name .. " requires whole seconds above zero")
  end

  return seconds
end

-- `--traceroute <path>` and `--run-timeout <seconds>`, each also as `--name=value`. A relative program path is
-- resolved against the plugin directory.
local function parse_arguments(arguments)
  local program = "traceroute"
  local timeout = 90
  local index = 1

  while index <= #arguments do
    local argument = arguments[index]
    local name, value = argument:match("^(%-%-[a-z-]+)=(.*)$")

    if name == nil then
      name = argument

      if name == "--traceroute" or name == "--run-timeout" then
        index = index + 1
        value = arguments[index]
      end
    end

    if name == "--traceroute" then
      if value == nil or value == "" then
        fail_argument("--traceroute requires a non-empty path")
      end

      program = value
    elseif name == "--run-timeout" then
      timeout = whole_seconds(value, "--run-timeout")
    else
      fail_argument("unknown argument: " .. argument)
    end

    index = index + 1
  end

  if program:find("/", 1, true) and program:sub(1, 1) ~= "/" and mndw.plugin.dir ~= "" then
    program = mndw.plugin.dir .. "/" .. program
  end

  return program, timeout
end

local program, run_timeout = parse_arguments(mndw.args)
local started_at = mndw.now()
local active_runs = 0
local total_runs = 0
local last = json.null

local function send(ws, value)
  ws:send(json.encode(value))
end

local function fail(ws, code, message)
  send(ws, {type = "error", code = code, message = message})
end

local function elapsed_ms(run)
  return math.floor((mndw.now() - run.started) * 1000)
end

-- The last non-empty line of stderr, 200 bytes at most, or the exit code.
local function failure_message(exit)
  local message = nil

  for line in (exit.stderr or ""):gmatch("[^\n]+") do
    local trimmed = line:gsub("^%s+", ""):gsub("%s+$", "")

    if trimmed ~= "" then
      message = trimmed
    end
  end

  if message ~= nil then
    local stop = math.min(#message, 200)
    -- A continuation byte at the cut means the preceding code point is incomplete.
    while stop < #message and message:byte(stop + 1) >= 128 and message:byte(stop + 1) < 192 do
      stop = stop - 1
    end
    return message:sub(1, stop)
  end

  if exit.signal ~= nil then
    return "exit code " .. tostring(128 + exit.signal)
  end

  return "exit code " .. tostring(exit.code or 1)
end

-- The host reports why the program ended: `exit`, `timeout` or `canceled` (a stop, or the connection is gone). A
-- connection that is gone can leave no exit table at all.
local function finish(run, exit)
  local result = {host = run.host, durationMs = elapsed_ms(run), hops = run.hops}

  if exit == nil or exit.reason == "canceled" then
    result.status = "stopped"
  elseif exit.reason == "timeout" then
    result.status = "timeout"
  elseif exit.code == 0 then
    result.status = "completed"
  else
    result.status = "failed"
    result.message = failure_message(exit)
  end

  return result
end

local function follow(ws, run)
  local ticker = mndw.every(1, function()
    if not run.finished then
      send(ws, {type = "tick", elapsedMs = elapsed_ms(run)})
    end
  end)

  while true do
    local line = run.proc:read_line()

    if line == nil then
      break
    end

    -- Lines printed after a stop stay out of the result (the host drops them as well).
    local hop = not run.stopping and rules.parse_line(line) or nil

    if hop ~= nil then
      run.hops[#run.hops + 1] = hop
      send(ws, {type = "hop", ttl = hop.ttl, probes = hop.probes})
    end
  end

  local exit = run.proc:wait()

  if ticker ~= nil then
    ticker:cancel() -- nil: the connection was gone before this follower began
  end

  run.finished = true
  active_runs = active_runs - 1
  last = finish(run, exit)

  send(ws, {
    type = "done",
    status = last.status,
    hops = #run.hops,
    durationMs = last.durationMs,
    message = last.message,
  })
end

mndw.http("GET", "/state", function()
  return {
    status = 200,
    headers = {["Cache-Control"] = "no-store"},
    json = {
      uptimeSeconds = mndw.now() - started_at,
      activeRuns = active_runs,
      totalRuns = total_runs,
      rssKb = mndw.rss_kb() or json.null,
      last = last,
    },
  }
end)

mndw.websocket("/trace", {}, function(ws)
  local run = nil

  while true do
    local data, kind = ws:receive()

    if data == nil then
      break -- the host stops the run with the connection
    end

    local request = rules.read_request(kind == "text" and json.decode(data) or nil)

    if request == nil then
      fail(ws, "INVALID_INPUT", "Invalid message")
    elseif request.type == "stop" then
      if run ~= nil and not run.finished then
        run.stopping = true
        run.proc:stop(0)
      end
    elseif (run ~= nil and not run.finished) or active_runs >= MAX_RUNS then
      fail(ws, "BUSY", "A run is already active")
    else
      -- The slot is taken before the start, so the count stays right if the start suspends this task.
      active_runs = active_runs + 1

      local proc, code = mndw.process.start({
        path = program,
        args = {"-n", "-q", "2", "-w", "1", "-m", tostring(request.maxHops), request.host},
        timeout = run_timeout,
      })

      if proc == nil then
        active_runs = active_runs - 1

        if code == "limit" then
          fail(ws, "BUSY", "A run is already active") -- the plugin's process cap is reached
        elseif code ~= "canceled" and code ~= "closed" then -- canceled: the connection is gone
          fail(ws, "MISSING_TOOL", "The traceroute program was not found")
        end
      else
        total_runs = total_runs + 1
        run = {proc = proc, host = request.host, started = mndw.now(), hops = json.array({})}
        send(ws, {type = "started", host = request.host, maxHops = request.maxHops})
        mndw.spawn(follow, ws, run)
      end
    end
  end
end)
