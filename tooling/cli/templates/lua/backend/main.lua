-- The page calls GET /hello through the host; this handler answers with JSON.
local mndw = require("mndw")

mndw.http("GET", "/hello", function()
  return {
    status = 200,
    json = {message = "Hello from Lua"},
  }
end)
