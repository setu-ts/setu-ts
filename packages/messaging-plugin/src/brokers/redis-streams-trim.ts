/**
 * Removes the entries of a Redis stream that every consumer group has finished
 * with: without it a stream keeps each message for ever.
 *
 * Internal: nothing here is exported from the package barrel.
 *
 * @module
 */
import type { IRedisStreamsClient } from '../interfaces/index.ts';

/** How long an entry stays at least, by the server's clock. */
const KEEP_MS = 3_600_000;
/** How long a group may hold a stream back before it is named. */
const HELD_BACK_MS = 86_400_000;

/**
 * Lua: `before(a, b)`, whether one entry id is older than another. Ids are
 * compared as text: their numbers do not fit a Lua number.
 */
export const ID_ORDER = `
local function parts(id)
  local dash = string.find(id, '-', 1, true)
  return string.sub(id, 1, dash - 1), string.sub(id, dash + 1)
end
local function less(a, b)
  if #a ~= #b then return #a < #b end
  return a < b
end
local function before(a, b)
  local ams, aseq = parts(a)
  local bms, bseq = parts(b)
  if ams ~= bms then return less(ams, bms) end
  return less(aseq, bseq)
end`;

// One script, so no group can be created, moved back or given an entry between
// reading the positions and trimming. `~` keeps the trim cheap: Redis removes only
// whole nodes, so up to about a hundred finished entries stay.
const TRIM = `
if redis.call('EXISTS', KEYS[1]) == 0 then return '' end
local groups = redis.call('XINFO', 'GROUPS', KEYS[1])
if #groups == 0 then return '' end
${ID_ORDER}
local time = redis.call('TIME')
local now = time[1] * 1000 + math.floor(time[2] / 1000)
local function ago(ms) return string.format('%.0f-0', math.max(0, now - ms)) end
local limit = ago(ARGV[1])
local late = ago(ARGV[2])
local holder = ''
for _, fields in ipairs(groups) do
  local group = {}
  for i = 1, #fields, 2 do group[fields[i]] = fields[i+1] end
  local open = {}
  if group.pending > 0 then table.insert(open, redis.call('XPENDING', KEYS[1], group.name)[2]) end
  -- Also with entries pending: a group moved back has older ones to read again.
  local next = redis.call('XRANGE', KEYS[1], '(' .. group['last-delivered-id'], '+', 'COUNT', 1)
  if next[1] then table.insert(open, next[1][1]) end
  for _, first in ipairs(open) do
    if before(first, limit) then
      limit = first
      holder = before(first, late) and group.name or ''
    end
  end
end
redis.call('XTRIM', KEYS[1], 'MINID', '~', limit)
return holder`;

/**
 * Trims one stream. An entry some group has not read or not acknowledged is
 * never removed, whether or not that group still has consumers, and nothing
 * newer than an hour is. A stream without groups is left alone.
 *
 * @param client - The broker's client
 * @param topic - The stream
 * @returns The group whose oldest unfinished entry has kept the stream from
 *   being trimmed for more than a day, if any
 * @throws What Redis refuses the script with
 */
export async function trimHandledEntries(
  client: IRedisStreamsClient,
  topic: string,
): Promise<string | undefined> {
  const holder = await client.call!(
    'EVAL',
    TRIM,
    '1',
    topic,
    String(KEEP_MS),
    String(HELD_BACK_MS),
  );
  return typeof holder === 'string' && holder !== '' ? holder : undefined;
}
