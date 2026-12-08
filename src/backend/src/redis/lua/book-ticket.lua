-- Atomic ticket booking script executed on single-threaded Redis
-- Returns 'SUCCESS', 'SOLD_OUT', 'LIMIT_EXCEEDED', or 'CACHE_MISS'

local ticket_key = KEYS[1]
local user_limit_key = KEYS[2]

local qty = tonumber(ARGV[1])
local max_per_user = tonumber(ARGV[2])

-- Enforce per-user ticket limit
local user_bought = tonumber(redis.call('GET', user_limit_key) or '0')
if (user_bought + qty) > max_per_user then
    return 'LIMIT_EXCEEDED'
end

-- Check available stock; return CACHE_MISS if key was evicted
local raw_available = redis.call('GET', ticket_key)
if not raw_available then
    return 'CACHE_MISS'
end

local available = tonumber(raw_available)
if available < qty then
    return 'SOLD_OUT'
end

-- Deduct inventory and increment user held counter with 30-day TTL
redis.call('DECRBY', ticket_key, qty)
redis.call('INCRBY', user_limit_key, qty)
redis.call('EXPIRE', user_limit_key, 2592000)

return 'SUCCESS'
