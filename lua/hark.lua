-- hark: live meeting transcripts beside your agent, inside Rex.
--
-- Loaded from ~/.config/rex/init.lua by `hark rex install`:
--   dofile("/path/to/lua/hark.lua").setup({ bin = { "/path/to/node", "/path/to/hark.js" } })
--
-- Optional setup options:
--   bin   command list that starts hark
--   keys  { beside = "cmd+shift+h", mic = "...", tab = "..." }

local M = {}

local SHELL = "com.superlogical.terminal.shell"
local LABEL = "hark"

function M.setup(opts)
  opts = opts or {}
  local bin = opts.bin or { "hark" }
  if type(bin) == "string" then bin = { bin } end

  local function argv(...)
    local out = {}
    for _, part in ipairs(bin) do out[#out + 1] = part end
    for _, part in ipairs({ ... }) do out[#out + 1] = part end
    return out
  end

  local function local_only(ctx)
    if ctx.server ~= nil then
      error("hark: start it from a session on this Mac (it records this Mac's audio).", 0)
    end
  end

  -- hark goes beside the focused pane (your agent), so requests can be typed into it.
  local function open_beside(ctx, label, command)
    local_only(ctx)
    local layout = { block = { flavor = SHELL, label = label, options = { command = command } } }
    if ctx.block_id == nil then
      local _, err = rex.session.new_window{ window_label = label, layout = layout, focus = true }
      if err ~= nil then error("hark: couldn't open a tab: " .. tostring(err), 0) end
      return
    end
    local _, err = rex.session.new_split{
      anchor_id = ctx.block_id,
      direction = "horizontal",
      side = "before",
      focus = true,
      layout = layout,
    }
    if err ~= nil then error("hark: couldn't open a split: " .. tostring(err), 0) end
  end

  rex.action{
    name = "hark_beside",
    title = "Hark: Transcribe Beside This Pane",
    description = "Start a live transcript of this Mac's audio next to the focused pane (your agent).",
    category = "Hark",
    keywords = "hark meeting transcript transcribe live captions agent listen record",
    run = function(ctx) open_beside(ctx, LABEL, argv("start")) end,
  }

  rex.action{
    name = "hark_mic",
    title = "Hark: Transcribe Microphone Beside This Pane",
    description = "Start a live transcript of the microphone (an in-room conversation) next to the focused pane.",
    category = "Hark",
    keywords = "hark meeting transcript microphone mic in person room",
    run = function(ctx) open_beside(ctx, LABEL .. " · mic", argv("start", "--mic")) end,
  }

  rex.action{
    name = "hark_tab",
    title = "Hark: Transcribe in New Tab",
    description = "Start a live transcript of this Mac's audio in its own tab.",
    category = "Hark",
    keywords = "hark meeting transcript tab",
    run = function(ctx)
      local_only(ctx)
      local layout = { block = { flavor = SHELL, label = LABEL, options = { command = argv("start") } } }
      local _, err = rex.session.new_window{ window_label = LABEL, layout = layout, focus = true }
      if err ~= nil then error("hark: couldn't open a tab: " .. tostring(err), 0) end
    end,
  }

  for short, key in pairs(opts.keys or {}) do
    rex.bind(key, "hark_" .. short)
  end
end

return M
