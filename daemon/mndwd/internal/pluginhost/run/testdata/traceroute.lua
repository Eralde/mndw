local mndw = require("mndw")
local json = mndw.json
local rules = require("rules")

local function parse_arguments(arguments)
  local program = "traceroute"
  local timeout = 90
  local index = 1

  while index <= #arguments do
    local argument = arguments[index]

    if argument == "--traceroute" then
      index = index + 1
      program = arguments[index]

      if program == nil or program == "" then
        error("--traceroute requires a non-empty path", 0)
      end
    elseif argument:sub(1, 13) == "--traceroute=" then
      program = argument:sub(14)

      if program == "" then
        error("--traceroute requires a non-empty path", 0)
      end
    elseif argument == "--run-timeout" then
      index = index + 1
      local value = arguments[index]

      if value == nil then
        error("--run-timeout requires whole seconds above zero", 0)
      end

      timeout = tonumber(value)

      if not value:find("^[0-9]+$") or timeout == nil or timeout <= 0 or timeout >= 9223372037 then
        error("--run-timeout requires whole seconds above zero", 0)
      end
    elseif argument:sub(1, 14) == "--run-timeout=" then
      local value = argument:sub(15)
      timeout = tonumber(value)

      if not value:find("^[0-9]+$") or timeout == nil or timeout <= 0 or timeout >= 9223372037 then
        error("--run-timeout requires whole seconds above zero", 0)
      end
    else
      error("unknown argument: " .. argument, 0)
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

local function failure_message(exit)
  local message = nil

  for line in (exit.stderr or ""):gmatch("[^\n]+") do
    local trimmed = line:gsub("^%s+", ""):gsub("%s+$", "")

    if trimmed ~= "" then
      message = trimmed
    end
  end

  if message ~= nil then
    return message:sub(1, 200)
  end

  if exit.signal ~= nil then
    return "exit code " .. tostring(128 + exit.signal)
  end

  return "exit code " .. tostring(exit.code or 1)
end

local function finish(run, exit)
  local status = run.status
  local message = nil

  if status == nil and exit ~= nil and exit.reason == "canceled" then
    status = "stopped"
  end

  if status == nil then
    if exit ~= nil and exit.code == 0 then
      status = "completed"
    else
      status = "failed"
      message = failure_message(exit or {})
    end
  end

  local result = {
    host = run.host,
    status = status,
    durationMs = math.floor((mndw.now() - run.started) * 1000),
    hops = run.hops,
  }

  if message ~= nil then
    result.message = message
  end

  return result
end

local function follow(ws, connection, run)
  local ticker = mndw.every(1, function()
    if not run.finished then
      send(ws, {type = "tick", elapsedMs = math.floor((mndw.now() - run.started) * 1000)})
    end
  end)
  local deadline = mndw.after(run_timeout, function()
    if not run.finished and run.status == nil and run.proc:kill() then
      run.status = "timeout"
    end
  end)

  while true do
    local line = run.proc:read_line()

    if line == nil then
      break
    end

    if run.status == nil then
      local hop = rules.parse_line(line)

      if hop ~= nil then
        run.hops[#run.hops + 1] = hop
        send(ws, {type = "hop", ttl = hop.ttl, probes = hop.probes})
      end
    end
  end

  local exit = run.proc:wait()
  ticker:cancel()
  deadline:cancel()
  run.finished = true

  local result = finish(run, exit)
  active_runs = active_runs - 1
  last = result
  connection.run = nil

  send(ws, {
    type = "done",
    status = result.status,
    hops = #run.hops,
    durationMs = result.durationMs,
    message = result.message,
  })
end

mndw.http("GET", "/state", function()
  return {
    status = 200,
    headers = { ["Cache-Control"] = "no-store" },
    json = {
      uptimeSeconds = mndw.now() - started_at,
      activeRuns = active_runs,
      totalRuns = total_runs,
      rssKb = mndw.rss_kb() or json.null,
      last = last,
    },
  }
end)

mndw.websocket("/trace", {max_message_bytes = 4096}, function(ws)
  local connection = {run = nil}

  while true do
    local data, kind = ws:receive()

    if data == nil then
      if connection.run ~= nil and connection.run.proc:kill() then
        connection.run.status = "stopped"
      end

      break
    end

    local message = kind == "text" and json.decode(data) or nil
    local request = rules.read_request(message)

    if request == nil then
      fail(ws, "INVALID_INPUT", "Invalid message")
    elseif request.type == "stop" then
      if connection.run ~= nil and connection.run.proc:kill() then
        connection.run.status = "stopped"
      end
    elseif connection.run ~= nil or active_runs >= 2 then
      fail(ws, "BUSY", "A run is already active")
    else
      active_runs = active_runs + 1

      local process, process_code = mndw.process.start({
        path = program,
        args = {"-n", "-q", "2", "-w", "1", "-m", tostring(request.maxHops), request.host},
      })

      if process == nil then
        active_runs = active_runs - 1
        if process_code == "busy" then
          fail(ws, "BUSY", "A run is already active")
        elseif process_code ~= "canceled" and process_code ~= "closed" then
          fail(ws, "MISSING_TOOL", "The traceroute program was not found")
        end
      else
        total_runs = total_runs + 1

        local run = {
          proc = process,
          host = request.host,
          started = mndw.now(),
          hops = json.array({}),
        }

        connection.run = run
        send(ws, {type = "started", host = request.host, maxHops = request.maxHops})
        mndw.spawn(follow, ws, connection, run)
      end
    end
  end
end)
