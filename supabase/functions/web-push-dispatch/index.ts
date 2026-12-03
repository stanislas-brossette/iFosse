import { createClient } from 'npm:@supabase/supabase-js@2.117.2'
import webPush from 'npm:web-push@3.6.7'
import { webPushHandler } from './handler.mjs'

const keys = [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'WEB_PUSH_ENABLED', 'WEB_PUSH_ENV',
  'WEB_PUSH_DISPATCH_SECRET', 'WEB_PUSH_VAPID_SUBJECT', 'WEB_PUSH_VAPID_PUBLIC_KEY', 'WEB_PUSH_VAPID_PRIVATE_KEY',
]
const env = Object.fromEntries(keys.map(key => [key, Deno.env.get(key)]))

Deno.serve(webPushHandler({
  env,
  serviceClient: () => createClient(env.SUPABASE_URL!, env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(1200) }) },
  }),
  prepare: webPush.generateRequestDetails.bind(webPush),
}))
