const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false,
});

async function migrar() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS contas (
      user_id BIGINT PRIMARY KEY,
      nickname TEXT,
      access_token TEXT,
      refresh_token TEXT,
      expires_at TIMESTAMPTZ,
      criado_em TIMESTAMPTZ DEFAULT now()
    );
    ALTER TABLE contas ADD COLUMN IF NOT EXISTS turbo_ativo BOOLEAN;
    ALTER TABLE contas ADD COLUMN IF NOT EXISTS erro TEXT;
    ALTER TABLE contas ADD COLUMN IF NOT EXISTS conectado_em TIMESTAMPTZ DEFAULT now();

    CREATE TABLE IF NOT EXISTS configuracoes (
      chave TEXT PRIMARY KEY,
      valor TEXT
    );

    CREATE TABLE IF NOT EXISTS pedidos_vistos (
      order_id BIGINT PRIMARY KEY,
      user_id BIGINT,
      status TEXT,
      shipment_id BIGINT,
      logistic_type TEXT,
      tags TEXT,
      resultado TEXT,
      verificado_em TIMESTAMPTZ DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS alertas (
      id SERIAL PRIMARY KEY,
      shipment_id BIGINT UNIQUE,
      order_id BIGINT,
      user_id BIGINT,
      nickname TEXT,
      tipo TEXT,
      itens TEXT,
      criado_em TIMESTAMPTZ DEFAULT now(),
      visto_em TIMESTAMPTZ
    );
    ALTER TABLE alertas ADD COLUMN IF NOT EXISTS pedido_em TIMESTAMPTZ;
    ALTER TABLE pedidos_vistos ADD COLUMN IF NOT EXISTS previsao TEXT;
    ALTER TABLE alertas ADD COLUMN IF NOT EXISTS pack_id BIGINT;
    ALTER TABLE alertas ADD COLUMN IF NOT EXISTS itens_por_pedido JSONB;
  `);
}

async function getConfig(chave, padrao = null) {
  const r = await pool.query('SELECT valor FROM configuracoes WHERE chave = $1', [chave]);
  return r.rows[0] ? r.rows[0].valor : padrao;
}

async function setConfig(chave, valor) {
  await pool.query(
    `INSERT INTO configuracoes (chave, valor) VALUES ($1, $2)
     ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor`,
    [chave, String(valor)]
  );
}

module.exports = { pool, migrar, getConfig, setConfig };
