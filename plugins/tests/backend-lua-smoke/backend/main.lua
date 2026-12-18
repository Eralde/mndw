-- A small process runner for the shared host checks. The program emits one line for each line of stdout.
local mndw = require("mndw")
local json = mndw.json

local MAX_RUNS = 2
local MAX_MODE_BYTES = 32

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

local function parse_arguments(arguments)
  local program = "backend/lines.sh"
  local timeout = 90
  local index = 1

  while index <= #arguments do
    local argument = arguments[index]
    local name, value = argument:match("^(%-%-[a-z-]+)=(.*)$")

    if name == nil then
      name = argument

      if name == "--program" or name == "--run-timeout" then
        index = index + 1
        value = arguments[index]
      end
    end

    if name == "--program" then
      if value == nil or value == "" then
        fail_argument("--program requires a non-empty path")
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

local function valid_mode(mode)
  if type(mode) ~= "string" or #mode < 1 or #mode > MAX_MODE_BYTES or mode:sub(1, 1) == "-" then
    return false
  end

  return mode:find("^[a-z0-9][a-z0-9%-]*$") ~= nil
end

local function read_request(kind, data)
  if kind ~= "text" then
    return nil
  end

  local ok, message = pcall(json.decode, data)

  if not ok or type(message) ~= "table" or message == json.null then
    return nil
  end

  if message.type == "stop" then
    return {type = "stop"}
  end

  if message.type ~= "start" or not valid_mode(message.mode) then
    return nil
  end

  return {type = "start", mode = message.mode}
end

local program, run_timeout = parse_arguments(mndw.args or {})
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

local function finish(run, exit)
  local result = {
    mode = run.mode,
    durationMs = elapsed_ms(run),
    lines = run.output,
  }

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

    if not run.stopping then
      run.lines = run.lines + 1
      local result = {n = run.lines, text = line}
      run.output[#run.output + 1] = result
      send(ws, {type = "line", n = result.n, text = result.text})
    end
  end

  local exit = run.proc:wait()

  if ticker ~= nil then
    ticker:cancel()
  end

  run.finished = true
  active_runs = active_runs - 1
  last = finish(run, exit)

  send(ws, {
    type = "done",
    status = last.status,
    lines = #run.output,
    durationMs = last.durationMs,
    message = last.message,
  })
end

mndw.http("GET", "/state", function()
  local last_copy = last

  if last ~= json.null then
    last_copy = {
      mode = last.mode,
      status = last.status,
      durationMs = last.durationMs,
      lines = last.lines,
      message = last.message or nil,
    }
  end

  return {
    status = 200,
    headers = {["Cache-Control"] = "no-store"},
    json = {
      uptimeSeconds = mndw.now() - started_at,
      activeRuns = active_runs,
      totalRuns = total_runs,
      rssKb = mndw.rss_kb() or json.null,
      last = last_copy,
    },
  }
end)

mndw.websocket("/stream", {}, function(ws)
  local run = nil

  while true do
    local data, kind = ws:receive()

    if data == nil then
      break
    end

    local request = read_request(kind, data)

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
      active_runs = active_runs + 1
      local proc, code = mndw.process.start({
        path = program,
        args = {request.mode},
        timeout = run_timeout,
      })

      if proc == nil then
        active_runs = active_runs - 1

        if code == "limit" then
          fail(ws, "BUSY", "A run is already active")
        elseif code ~= "canceled" and code ~= "closed" then
          fail(ws, "MISSING_TOOL", "The line program was not found")
        end
      else
        total_runs = total_runs + 1
        run = {proc = proc, mode = request.mode, started = mndw.now(), lines = 0, output = json.array({})}
        send(ws, {type = "started", mode = request.mode})
        mndw.spawn(follow, ws, run)
      end
    end
  end
end)
