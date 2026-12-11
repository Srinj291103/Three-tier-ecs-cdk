'use strict';
const http = require('http');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT || 8080);

// Connection settings arrive as env vars; DB_PASSWORD is injected by ECS from Secrets Manager.
const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || 'appdb',
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  ssl: { rejectUnauthorized: false }, // RDS enforces TLS; in-VPC traffic only
  connectionTimeoutMillis: 3000,
});

const send = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

http
  .createServer(async (req, res) => {
    const path = req.url.split('?')[0];

    // Liveness only: must never depend on the database, or a DB blip restarts every task.
    if (path === '/health') return send(res, 200, { status: 'ok' });

    // Reached through the ALB (/api/*). Reports real database connectivity.
    if (path === '/api/status') {
      try {
        const { rows } = await pool.query('SELECT now() AS db_time');
        return send(res, 200, { api: 'up', database: 'connected', dbTime: rows[0].db_time });
      } catch (err) {
        return send(res, 503, { api: 'up', database: 'unreachable', error: err.code || err.message });
      }
    }
    send(res, 404, { error: 'not found' });
  })
  .listen(PORT, () => console.log(`tier-api listening on ${PORT}`));
