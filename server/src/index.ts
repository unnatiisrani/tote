import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { env } from './env.js'

const app = new Hono()
app.use('*', cors())
app.get('/health', c => c.text('ok'))

serve({ fetch: app.fetch, port: env.port, hostname: '0.0.0.0' }, info => {
  console.log(`tote server on :${info.port}`)
})
