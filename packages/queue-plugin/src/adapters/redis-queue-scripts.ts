/**
 * Lua scripts that make each multi-command {@link RedisQueue} transition one
 * atomic server-side unit (M101a). Internal — never barrel-exported.
 *
 * The default `commandTimeoutMs` rejects a command LOCALLY while the server
 * still applies it once it answers again, so a transition issued as several
 * commands can be cut part-way: a timed-out `ZREM` in `reserve` applied on
 * resume, with the following `ZADD` never sent, left the job in neither the
 * ready nor the processing set — lost with its payload still present. A script
 * runs entirely or not at all, so a timeout can leave only the whole
 * transition applied or none of it.
 *
 * Since M149 the scripts also maintain the per-job record hash
 * (`queue:<name>:record:<id>`, plan R2), the per-priority ready sets (plan D4:
 * level 0 stays in the legacy `queue:<name>:ready` key, levels 1–9 in
 * `queue:<name>:ready:<p>`), and the shared start-rate window (plan D5). Every
 * key derives from the job name, so all of them share one hash slot. Record
 * writes only run when the adapter passes its records flag, and the settle-side
 * writes run only after the claim check, so a superseded or timed-out attempt
 * can never write (plan F1).
 *
 * @module
 */

/**
 * Scores a waiting job. Redis sorts equal scores by member, which is a random
 * id, so each job takes one step of 1/4096 ms after the last one of its
 * millisecond and jobs added together run in the order they were added. When no
 * step is left (4096 jobs in one millisecond, or a clock past September 2039,
 * where a double no longer holds the step) the id decides again.
 *
 * A number is written with `%.17g`: Lua's own conversion drops the fraction.
 */
const WAITING_SCORE = `
local function waitingScore(key, availableAtMs)
  local ms = math.ceil(tonumber(availableAtMs))
  local last = redis.call('ZREVRANGEBYSCORE', key, '(' .. string.format('%.17g', ms + 1),
    string.format('%.17g', ms), 'WITHSCORES', 'LIMIT', 0, 1)
  local score = ms
  if last[2] then
    score = tonumber(last[2]) + 1 / 4096
    if score >= ms + 1 then score = tonumber(last[2]) end
  end
  return string.format('%.17g', score)
end
`;

const SERVER_TIME = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
`;

const WRITE_READY_JOB = `${WAITING_SCORE}
local function writeReadyJob(jobs, ready, record, id, payload, name, due, now)
  local state = 'waiting'
  if due > now then state = 'delayed' end
  redis.call('HSET', jobs, id, payload)
  redis.call('ZADD', ready, waitingScore(ready, due), id)
  if record ~= '' then
    redis.call('HSET', record, 'id', id, 'name', name, 'state', state, 'attempts', '0', 'enqueuedAt', tostring(now), 'dueAt', tostring(due))
  end
end
`;

/**
 * `enqueue`: store the payload, make the job due at its priority level, and
 * create the job's record.
 *
 * The due time comes from the server's clock: a wait (`ARGV[7]`, empty when
 * none was given) is measured from the TIME read here, and without a wait the
 * carried `availableAtMs` is kept as the due time. The caller's clock is never
 * compared against the server's, so replicas whose clocks disagree agree
 * about when a job is due. The record carries that due time as `dueAt`, with
 * the state `delayed` while it is ahead of the server's clock and `waiting`
 * once it is not.
 *
 * KEYS: jobs, ready levels 0–9 (level `p` at index `2 + p`), record prefix.
 * ARGV: id, payload, availableAtMs, priority, recordsEnabled, name, waitMs.
 */
export const ENQUEUE_SCRIPT: string = `${WRITE_READY_JOB}${SERVER_TIME}
local prio = tonumber(ARGV[4]) or 0
if prio < 0 or prio > 9 then prio = 0 end
local due = tonumber(ARGV[3])
if ARGV[7] ~= '' then due = now + tonumber(ARGV[7]) end
local record = ''
if ARGV[5] == '1' then record = KEYS[12] .. ARGV[1] end
writeReadyJob(KEYS[1], KEYS[2 + prio], record, ARGV[1], ARGV[2], ARGV[6], due, now)
return 1
`;

/**
 * `reserve`: reclaim expired claims, honour the shared start-rate window, then
 * lease due jobs from the highest priority level down. TIME requires Redis 5+
 * script-effects replication. Payload bytes are returned unchanged, beside the
 * stall count and new token; Lua never re-encodes job data.
 *
 * One clock throughout: the scripts that write a ready-set score read the
 * server's TIME when they write it — a wait is measured from it, and without a
 * wait the carried due time is kept — so this script compares due selection
 * and a reclaimed lease against its own TIME read, and a replica's own clock
 * decides nothing. Replicas whose clocks disagree with the server's, or with
 * each other's, still agree about when a job is due.
 *
 * KEYS: ready levels 0–9 (level `p` at index `1 + p`), processing, jobs,
 * claims, stalls, claimseq, rate, rate config, record prefix.
 * ARGV: limit, visibilityTimeoutMs, limiterActive, limiterMax,
 * limiterDurationMs, recordsEnabled.
 *
 * Returns the leased rows as `{id, payload, stalls, token}` tables, so the
 * caller can read the stored body against the id it was stored under. The rate
 * window is shared across instances, and each reserve enforces ITS OWN
 * limiter on it: the count is `ZCOUNT` over [now − its durationMs, now], so
 * a shorter window never empties the window for other instances. The prune
 * removes only entries older than the LONGEST duration any instance has used
 * (`maxDurationMs` in the config hash), so the sorted set holds at most the
 * starts inside that longest window. The hash expires after twice that
 * duration with no reserve; only then can the window shrink to a shorter
 * duration.
 * The config hash stores the last-seen setting; when it differs from the
 * caller's values, the string `RATE_CONFIG_CONFLICT` precedes the rows and
 * the caller warns once per differing value.
 */
export const RESERVE_SCRIPT: string = `${WAITING_SCORE}
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local expired = redis.call('ZRANGEBYSCORE', KEYS[11], '-inf', now, 'LIMIT', 0, ARGV[1])
for _, id in ipairs(expired) do
  redis.call('ZREM', KEYS[11], id)
  redis.call('HDEL', KEYS[13], id)
  if redis.call('HEXISTS', KEYS[12], id) == 1 then
    local prio = 0
    local ok, decoded = pcall(cjson.decode, redis.call('HGET', KEYS[12], id))
    if ok and type(decoded) == 'table' and decoded['priority'] ~= nil then
      local n = tonumber(decoded['priority']) or 0
      if n >= 0 and n <= 9 then prio = math.floor(n) end
    end
    redis.call('HINCRBY', KEYS[14], id, 1)
    redis.call('ZADD', KEYS[1 + prio], waitingScore(KEYS[1 + prio], now), id)
  else
    for p = 0, 9 do redis.call('ZREM', KEYS[1 + p], id) end
    redis.call('HDEL', KEYS[14], id)
  end
end
local conflict = nil
local budget = tonumber(ARGV[1])
if ARGV[3] == '1' then
  -- The shared window is counted with the CALLER'S OWN duration
  -- (ZCOUNT over [now - durationMs, now]), and pruned only with the LONGEST
  -- duration any instance has used ('maxDurationMs'), so a shorter window
  -- cannot empty the window for other instances. That longest duration is
  -- kept until the hash expires, twice its length after the last reserve.
  local cfgMax = redis.call('HGET', KEYS[17], 'max')
  local cfgDur = redis.call('HGET', KEYS[17], 'durationMs')
  local cfgMaxDur = tonumber(redis.call('HGET', KEYS[17], 'maxDurationMs') or '0') or 0
  if cfgMax and (cfgMax ~= ARGV[4] or cfgDur ~= ARGV[5]) then
    conflict = 'RATE_CONFIG_CONFLICT'
  end
  local longest = tonumber(ARGV[5])
  if cfgMaxDur > longest then longest = cfgMaxDur end
  redis.call('ZREMRANGEBYSCORE', KEYS[16], 0, now - longest)
  redis.call('HSET', KEYS[17], 'max', ARGV[4], 'durationMs', ARGV[5],
    'maxDurationMs', tostring(longest))
  redis.call('PEXPIRE', KEYS[17], longest * 2)
  local room = tonumber(ARGV[4]) -
    tonumber(redis.call('ZCOUNT', KEYS[16], now - tonumber(ARGV[5]), '+inf'))
  if room < budget then budget = room end
  if budget < 0 then budget = 0 end
end
local out = {}
if conflict then table.insert(out, conflict) end
if budget > 0 then
  local remaining = budget
  -- Every step of this millisecond is due.
  local past = '(' .. string.format('%.17g', math.floor(now) + 1)
  -- An id whose payload is gone takes no slot, so a level is read again after
  -- one; at most 1000 of them are dropped in one call.
  local gone = 0
  for p = 9, 0, -1 do
   while remaining > 0 and gone < 1000 do
    local ids = redis.call('ZRANGEBYSCORE', KEYS[1 + p], '-inf', past, 'LIMIT', 0, remaining)
    if #ids == 0 then break end
    for _, id in ipairs(ids) do
      redis.call('ZREM', KEYS[1 + p], id)
      local raw = redis.call('HGET', KEYS[12], id)
      if raw then
        redis.call('INCR', KEYS[15])
        local token = redis.call('GET', KEYS[15])
        redis.call('ZADD', KEYS[11], now + tonumber(ARGV[2]), id)
        redis.call('HSET', KEYS[13], id, token)
        if ARGV[3] == '1' then redis.call('ZADD', KEYS[16], now, token) end
        local stalls = tonumber(redis.call('HGET', KEYS[14], id) or '0')
        local payloadAttempts = 0
        local ok, decoded = pcall(cjson.decode, raw)
        if ok and type(decoded) == 'table' and decoded['attempts'] ~= nil then
          local n = tonumber(decoded['attempts']) or 0
          payloadAttempts = n
        end
        if ARGV[6] == '1' then
          local rk = KEYS[18] .. id
          -- The SAME rule the adapter applies to the returned rows:
          -- max(payloadAttempts, 1) + stalls (the stalls were
          -- seeded into the base and then added again).
          redis.call('HSET', rk, 'state', 'active', 'attempts',
            tostring(math.max(payloadAttempts, 1) + stalls))
          if redis.call('HGET', rk, 'enqueuedAt') == false then
            redis.call('HSET', rk, 'enqueuedAt', tostring(now))
          end
        end
        table.insert(out, {id, raw, stalls, token})
        remaining = remaining - 1
        if remaining <= 0 then break end
      else
        gone = gone + 1
        redis.call('ZREM', KEYS[11], id)
        redis.call('HDEL', KEYS[13], id)
        redis.call('HDEL', KEYS[14], id)
        if gone >= 1000 then break end
      end
    end
   end
  end
end
return out
`;

/**
 * `reserve` and `requeue` use this to set aside one leased row whose stored
 * body no reader accepts. The claim is checked first, exactly as
 * `DEAD_LETTER_SCRIPT` checks it: when another delivery owns the job, nothing
 * is touched. This delivery's lease, claim, stall count and start-rate entry
 * go; the payload moves to the dead-jobs hash when a retention is
 * configured and stays where dead jobs keep it otherwise; the id joins the
 * dead set; and the record finishes as `failed`. The dead-set score and the
 * record stamp are the caller's time, as in `DEAD_LETTER_SCRIPT`, so one sweep
 * reads every score of the dead set. The payload bytes are never re-encoded.
 *
 * KEYS: processing, dead, jobs, dead-jobs, claims, stalls, rate, record
 * prefix.
 * ARGV: id, token, move ('1' when a retention is configured),
 * recordsEnabled, retainFailedMs, nowMs.
 *
 * Returns `1` when this delivery owned the claim and the job was set aside,
 * `0` when the claim belonged to another delivery, which then owns the job.
 */
export const SET_ASIDE_SCRIPT = `
if redis.call('HGET', KEYS[5], ARGV[1]) ~= ARGV[2] then return 0 end
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('HDEL', KEYS[5], ARGV[1])
redis.call('HDEL', KEYS[6], ARGV[1])
if ARGV[3] == '1' then
  local raw = redis.call('HGET', KEYS[3], ARGV[1])
  if raw then
    redis.call('HSET', KEYS[4], ARGV[1], raw)
    redis.call('HDEL', KEYS[3], ARGV[1])
  end
end
redis.call('ZADD', KEYS[2], ARGV[6], ARGV[1])
redis.call('ZREM', KEYS[7], ARGV[2])
if ARGV[4] == '1' then
  local rk = KEYS[8] .. ARGV[1]
  redis.call('HSET', rk, 'state', 'failed', 'finishedAt', ARGV[6])
  redis.call('PEXPIRE', rk, ARGV[5])
end
return 1
`;

/**
 * `ack`: drop a finished job from processing, delete its payload, and finish
 * its record with the stored result — or the not-stored failure name.
 *
 * KEYS: processing, jobs, claims, stalls, record prefix.
 * ARGV: id, token, resultJson (empty when none), failureName (empty when
 * none), recordsEnabled, retainCompletedMs.
 */
export const ACK_SCRIPT = `
if redis.call('HGET', KEYS[3], ARGV[1]) ~= ARGV[2] then return 0 end
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('HDEL', KEYS[2], ARGV[1])
redis.call('HDEL', KEYS[3], ARGV[1])
redis.call('HDEL', KEYS[4], ARGV[1])
if ARGV[5] == '1' then
  local clock = redis.call('TIME')
  local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
  local rk = KEYS[5] .. ARGV[1]
  redis.call('HSET', rk, 'state', 'completed', 'finishedAt', tostring(now))
  if ARGV[3] ~= '' then redis.call('HSET', rk, 'result', ARGV[3]) end
  if ARGV[4] ~= '' then redis.call('HSET', rk, 'failure', ARGV[4]) end
  redis.call('PEXPIRE', rk, ARGV[6])
end
return 1
`;

/**
 * `requeue`: write the updated payload and move the job from processing back
 * to the ready level its payload carries. The payload is computed by the
 * caller from a prior read, so the script never re-encodes job data.
 *
 * The due time comes from the server's clock: a wait (`ARGV[7]`, empty when
 * none was given) is measured from the TIME read here, and without a wait the
 * carried `availableAtMs` is kept as the due time. The record carries that
 * due time as `dueAt`, the state `delayed` while the due time is ahead of the
 * server's clock and `waiting` once it is not, and the number of runs already
 * started — the caller counts the attempt that comes next, so one is taken
 * off (never below zero). A job that is given back before it started
 * (`ARGV[8]`) also gives back its entry in the start-rate window.
 *
 * KEYS: jobs, processing, ready levels 0–9 (level `p` at index `3 + p`),
 * claims, stalls, record prefix, rate.
 * ARGV: id, payload, availableAtMs, token, recordsEnabled, attempts, waitMs,
 * unstarted.
 */
export const REQUEUE_SCRIPT: string = `${WAITING_SCORE}
if redis.call('HGET', KEYS[13], ARGV[1]) ~= ARGV[4] then return 0 end
local prio = 0
local ok, decoded = pcall(cjson.decode, ARGV[2])
if ok and type(decoded) == 'table' and decoded['priority'] ~= nil then
  local n = tonumber(decoded['priority']) or 0
  if n >= 0 and n <= 9 then prio = math.floor(n) end
end
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local due = tonumber(ARGV[3])
if ARGV[7] ~= '' then due = now + tonumber(ARGV[7]) end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('ZADD', KEYS[3 + prio], waitingScore(KEYS[3 + prio], due), ARGV[1])
redis.call('HDEL', KEYS[13], ARGV[1])
redis.call('HDEL', KEYS[14], ARGV[1])
if ARGV[8] == '1' then redis.call('ZREM', KEYS[16], ARGV[4]) end
if ARGV[5] == '1' then
  local recorded = tonumber(ARGV[6]) or 0
  recorded = math.floor(recorded) - 1
  if recorded < 0 then recorded = 0 end
  local state = 'waiting'
  if due > now then state = 'delayed' end
  redis.call('HSET', KEYS[15] .. ARGV[1], 'state', state, 'attempts', tostring(recorded), 'dueAt', tostring(due))
end
return 1
`;

/**
 * `deadLetter`: move a job from processing into the dead set, first moving
 * its payload into the dead-jobs hash when retention is active (`move` = `1`),
 * and finish its record with the thrown value's name.
 *
 * KEYS: processing, dead, jobs, dead-jobs, claims, stalls, record prefix.
 * ARGV: id, nowMs, move, token, recordsEnabled, failureName, retainFailedMs.
 */
export const DEAD_LETTER_SCRIPT = `
if redis.call('HGET', KEYS[5], ARGV[1]) ~= ARGV[4] then return 0 end
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('HDEL', KEYS[5], ARGV[1])
redis.call('HDEL', KEYS[6], ARGV[1])
if ARGV[3] == '1' then
  local raw = redis.call('HGET', KEYS[3], ARGV[1])
  if raw then
    redis.call('HSET', KEYS[4], ARGV[1], raw)
    redis.call('HDEL', KEYS[3], ARGV[1])
  end
end
redis.call('ZADD', KEYS[2], ARGV[2], ARGV[1])
if ARGV[5] == '1' then
  local rk = KEYS[7] .. ARGV[1]
  redis.call('HSET', rk, 'state', 'failed', 'finishedAt', ARGV[2])
  if ARGV[6] ~= '' then redis.call('HSET', rk, 'failure', ARGV[6]) end
  redis.call('PEXPIRE', rk, ARGV[7])
end
return 1
`;

/**
 * `updateProgress`: write one validated progress value into the job's record,
 * only for the delivery that still owns the claim (plan F1).
 *
 * KEYS: claims, record prefix. ARGV: id, token, progressJson.
 */
export const UPDATE_PROGRESS_SCRIPT = `
if redis.call('HGET', KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
redis.call('HSET', KEYS[2] .. ARGV[1], 'progress', ARGV[3])
return 1
`;

/**
 * `getRecord`: read the job's whole record hash in ONE server-side call, so
 * a concurrent ack, requeue or expiry cannot tear the fields apart.
 * Records already require `eval`, so the read uses the same path.
 *
 * The read takes the server's TIME and answers `waiting` for a record whose
 * state is `delayed` and whose `dueAt` has come — a job whose wait is over
 * reads as available although nothing has touched it. A record without a
 * `dueAt`, as every record written before the field existed, reads with the
 * state it carries.
 *
 * KEYS: the record hash (`queue:<name>:record:<id>`). Returns the flat
 * `{field, value, …}` list, empty for a missing key.
 */
export const GET_RECORD_SCRIPT = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local flat = redis.call('HGETALL', KEYS[1])
local state = nil
local dueAt = nil
for i = 1, #flat, 2 do
  if flat[i] == 'state' then state = flat[i + 1] end
  if flat[i] == 'dueAt' then dueAt = tonumber(flat[i + 1]) end
end
if state == 'delayed' and dueAt ~= nil and dueAt <= now then
  for i = 1, #flat, 2 do
    if flat[i] == 'state' then flat[i + 1] = 'waiting' end
  end
end
return flat
`;

/**
 * `depths`: count each state, with `ready` the sum of every priority level
 * (plan F3).
 *
 * KEYS: ready levels 0–9 (level `p` at index `1 + p`), processing, dead.
 * Returns `{ready, processing, dead}`.
 */
export const DEPTHS_SCRIPT = `
local ready = 0
for p = 0, 9 do
  ready = ready + redis.call('ZCARD', KEYS[1 + p])
end
return {ready, redis.call('ZCARD', KEYS[11]), redis.call('ZCARD', KEYS[12])}
`;

/**
 * Renew only the current delivery using the Redis server's clock.
 * KEYS: processing, claims. ARGV: id, token, visibilityTimeoutMs.
 */
export const EXTEND_SCRIPT = `
if redis.call('HGET', KEYS[2], ARGV[1]) ~= ARGV[2] then return 0 end
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[1])
return 1
`;

/** The string that precedes the rows when the registered limiter differs. */
export const RATE_CONFIG_CONFLICT = 'RATE_CONFIG_CONFLICT';

/** Reads the clock and the text to validate before storing a schedule. @since 0.15.0 */
export const READ_SCHEDULE_SCRIPT: string = `${SERVER_TIME}
local body = redis.call('HGET', KEYS[1], ARGV[1])
return {now, body, body and redis.sha1hex(body) or ''}
`;

/**
 * Stores a schedule, retaining a readable same-cron schedule's score.
 * The caller calculates the candidate score using the server clock. It names
 * the body it read by its SHA-1 digest: text that a client decoded from bytes
 * that are not UTF-8 never equals the stored bytes again.
 * @since 0.15.0
 */
export const STORE_SCHEDULE_SCRIPT: string = `
local prior = redis.call('HGET', KEYS[1], ARGV[1])
local score = redis.call('ZSCORE', KEYS[2], ARGV[1])
local epoch = redis.call('GET', KEYS[3])
local restoring = ARGV[6] == '1'
local same = prior == ARGV[3]
local observed = (prior and redis.sha1hex(prior) or '') == ARGV[7]
if not restoring and not same and not observed then return {epoch, -1} end
if not epoch then
  epoch = ARGV[5]
  redis.call('SET', KEYS[3], epoch)
end
if restoring and prior then return {epoch, 0} end
local t = score and tonumber(score)
local hold = (same or ARGV[8] == '2') and t and math.abs(t) <= 8640000000000000 and t == math.floor(t)
redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
if not hold then redis.call('ZADD', KEYS[2], ARGV[4], ARGV[1]) end
return {epoch, 1}
`;

const SCHEDULE_ROWS = `
local function rows(scores)
  local result = {}
  for i = 1, #scores, 2 do
    local id = scores[i]
    local body = redis.call('HGET', KEYS[1], id)
    result[#result + 1] = {id, body, scores[i + 1], body and redis.sha1hex(body) or ''}
  end
  return result
end
`;

/** Reads active schedule bodies and scores. @since 0.15.0 */
export const LIST_SCHEDULES_SCRIPT: string = `${SCHEDULE_ROWS}
return rows(redis.call('ZRANGE', KEYS[2], 0, -1, 'WITHSCORES'))
`;

/** Due schedules read in one batch. @since 0.15.0 */
export const DUE_SCHEDULES_LIMIT: number = 100;

/** Reads the clock, one due batch from an offset, and the presence of remembered schedules. @since 0.15.0 */
export const DUE_SCHEDULES_SCRIPT: string = `${SCHEDULE_ROWS}${SERVER_TIME}
local epoch = redis.call('GET', KEYS[3])
local exists = {}
for i = 2, #ARGV do
  exists[#exists + 1] = redis.call('HEXISTS', KEYS[1], ARGV[i])
end
return {now, epoch, exists, rows(redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now, 'WITHSCORES', 'LIMIT', ARGV[1], ${DUE_SCHEDULES_LIMIT}))}
`;

/** Removes the stored schedule and its due entry. @since 0.15.0 */
export const REMOVE_SCHEDULE_SCRIPT: string = `
-- Fails before the first write if the due key holds another type.
redis.call('ZSCORE', KEYS[2], ARGV[1])
local found = redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
return found
`;

/**
 * Compares the digest of the original body and its score, then fires or sets aside one occurrence.
 * Returns 1 when it did, 2 when the schedule was removed or moved to a later time, and 0 otherwise.
 * @since 0.15.0
 */
export const FIRE_SCHEDULE_SCRIPT: string = `${WRITE_READY_JOB}${SERVER_TIME}
local body = redis.call('HGET', KEYS[1], ARGV[1])
local due = redis.call('ZSCORE', KEYS[2], ARGV[1])
if not due then return 2 end
if due ~= ARGV[4] and tonumber(due) ~= tonumber(ARGV[4]) then
  if tonumber(due) > tonumber(ARGV[4]) then return 2 end
  return 0
end
if ARGV[2] == '0' then
  if body then return 0 end
elseif not body or redis.sha1hex(body) ~= ARGV[3] then return 0 end
if ARGV[5] == '' then
  redis.call('ZREM', KEYS[2], ARGV[1])
else
  -- Redis does not roll back a script after a command error.
  local record = KEYS[5] or ''
  redis.call('ZCARD', KEYS[4])
  if record ~= '' then redis.call('HLEN', record) end
  if not tonumber(ARGV[5]) then return redis.error_reply('Invalid recurring schedule time') end
  writeReadyJob(KEYS[3], KEYS[4], record, ARGV[6], ARGV[7], ARGV[8], now, now)
  redis.call('ZADD', KEYS[2], ARGV[5], ARGV[1])
end
return 1
`;
