// Conexão com a API do Mercado Livre: OAuth, renovação de token e chamadas GET.
const { pool } = require('./db');

const API = 'https://api.mercadolibre.com';
const AUTH_URL = 'https://auth.mercadolivre.com.br/authorization';

function redirectUri() {
  return `${process.env.APP_BASE_URL}/ml/callback`;
}

function urlAutorizacao(state) {
  const p = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.ML_CLIENT_ID,
    redirect_uri: redirectUri(),
    state,
  });
  return `${AUTH_URL}?${p}`;
}

async function postToken(params) {
  const resp = await fetch(`${API}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      client_id: process.env.ML_CLIENT_ID,
      client_secret: process.env.ML_CLIENT_SECRET,
      ...params,
    }),
  });
  const dados = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(`OAuth ${resp.status}: ${dados.error || ''} ${dados.message || ''}`);
    err.codigo = dados.error;
    throw err;
  }
  return dados;
}

async function trocarCodigo(code) {
  return postToken({ grant_type: 'authorization_code', code, redirect_uri: redirectUri() });
}

async function salvarTokens(userId, t) {
  const expira = new Date(Date.now() + (t.expires_in || 21600) * 1000);
  await pool.query(
    `UPDATE contas SET access_token = $2, refresh_token = $3, expires_at = $4, erro = NULL WHERE user_id = $1`,
    [userId, t.access_token, t.refresh_token, expira]
  );
}

// O refresh_token do ML só pode ser usado uma vez: evita duas renovações simultâneas da mesma conta.
const renovando = new Map();

async function renovar(userId) {
  if (renovando.has(userId)) return renovando.get(userId);
  const p = (async () => {
    try {
      const r = await pool.query('SELECT refresh_token FROM contas WHERE user_id = $1', [userId]);
      if (!r.rows[0]) throw new Error('Conta não encontrada');
      const t = await postToken({ grant_type: 'refresh_token', refresh_token: r.rows[0].refresh_token });
      await salvarTokens(userId, t);
      return t.access_token;
    } catch (e) {
      if (e.codigo === 'invalid_grant') {
        await pool.query(`UPDATE contas SET erro = 'reconectar' WHERE user_id = $1`, [userId]);
      }
      throw e;
    } finally {
      renovando.delete(userId);
    }
  })();
  renovando.set(userId, p);
  return p;
}

async function tokenValido(userId) {
  const r = await pool.query('SELECT access_token, expires_at, erro FROM contas WHERE user_id = $1', [userId]);
  const c = r.rows[0];
  if (!c) throw new Error('Conta não encontrada');
  if (c.erro === 'reconectar') throw new Error('Conta precisa ser reconectada');
  const faltaMs = new Date(c.expires_at).getTime() - Date.now();
  if (faltaMs > 5 * 60 * 1000) return c.access_token;
  return renovar(userId);
}

async function mlGet(userId, caminho, tokenDireto) {
  const chamar = (token) =>
    fetch(`${API}${caminho}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });

  let token = tokenDireto || (await tokenValido(userId));
  let resp = await chamar(token);
  if (resp.status === 401 && !tokenDireto) {
    token = await renovar(userId);
    resp = await chamar(token);
  }
  if (!resp.ok) {
    const txt = await resp.text().catch(() => '');
    const err = new Error(`GET ${caminho} → ${resp.status} ${txt.slice(0, 200)}`);
    err.status = resp.status;
    throw err;
  }
  return resp.json();
}

// Doc oficial: contas com Turbo ativo trazem a tag "turbo" em /users/{id}/shipping_preferences
async function atualizarSeloTurbo(userId) {
  try {
    const prefs = await mlGet(userId, `/users/${userId}/shipping_preferences`);
    const ativo = Array.isArray(prefs.tags) && prefs.tags.includes('turbo');
    await pool.query('UPDATE contas SET turbo_ativo = $2 WHERE user_id = $1', [userId, ativo]);
  } catch (e) {
    console.error(`[turbo-selo] conta ${userId}:`, e.message);
  }
}

module.exports = { urlAutorizacao, trocarCodigo, mlGet, atualizarSeloTurbo };
