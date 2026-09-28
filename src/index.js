// Erros soltos nunca derrubam o servidor (lição do Painel Arello)
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { pool, migrar, getConfig, setConfig } = require('./db');
const ml = require('./ml');
const detector = require('./detector');

const obrigatorias = ['DATABASE_URL', 'PANEL_PASSWORD', 'ML_CLIENT_ID', 'ML_CLIENT_SECRET', 'APP_BASE_URL'];
const faltando = obrigatorias.filter((v) => !process.env[v]);
if (faltando.length) console.error('Variáveis de ambiente faltando:', faltando.join(', '));

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// ---------- Login por senha única ----------
const TOKEN_LOGIN = crypto.createHash('sha256').update(`${process.env.PANEL_PASSWORD}|painel-turbo`).digest('hex');

function lerCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function setCookie(res, nome, valor, maxAgeSeg) {
  const seguro = (process.env.APP_BASE_URL || '').startsWith('https') ? '; Secure' : '';
  res.append('Set-Cookie', `${nome}=${encodeURIComponent(valor)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeg}${seguro}`);
}

const ABERTAS = ['/login', '/ml/notificacoes', '/saude'];
app.use((req, res, next) => {
  if (ABERTAS.includes(req.path)) return next();
  if (lerCookies(req).auth === TOKEN_LOGIN) return next();
  if (req.path.startsWith('/api') || req.path === '/eventos') return res.status(401).json({ erro: 'login' });
  return res.redirect('/login');
});

const paginaLogin = (erro) => `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Entrar · Pedidos turbo</title>
<link href="https://fonts.googleapis.com/css2?family=Atkinson+Hyperlegible:wght@400;700&display=swap" rel="stylesheet">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#EEF1F4;color:#16232C;font-family:'Atkinson Hyperlegible',system-ui,sans-serif}
form{display:grid;gap:14px;width:min(340px,90vw)}h1{font-size:2rem;margin:0 0 8px}
input,button{font:inherit;font-size:1.2rem;padding:14px;border-radius:10px;border:2px solid #CBD3DA}
button{background:#16232C;color:#fff;border-color:#16232C;font-weight:700;cursor:pointer}
p{color:#C0392B;margin:0}</style></head><body>
<form method="post" action="/login"><h1>Pedidos turbo</h1>
<input type="password" name="senha" placeholder="Senha do painel" autofocus required>
${erro ? '<p>Senha incorreta. Tente de novo.</p>' : ''}<button>Entrar</button></form></body></html>`;

app.get('/login', (req, res) => res.send(paginaLogin(false)));
app.post('/login', (req, res) => {
  if (req.body.senha === process.env.PANEL_PASSWORD) {
    setCookie(res, 'auth', TOKEN_LOGIN, 60 * 60 * 24 * 365);
    return res.redirect('/');
  }
  res.status(401).send(paginaLogin(true));
});
app.get('/saude', (req, res) => res.send('ok'));

// ---------- Tempo real para a tela (Server-Sent Events) ----------
const telas = new Set();
app.get('/eventos', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write('data: conectado\n\n');
  telas.add(res);
  req.on('close', () => telas.delete(res));
});
function avisarTelas() {
  for (const t of telas) {
    try { t.write('data: mudou\n\n'); } catch (_) { /* tela fechada */ }
  }
}
setInterval(() => {
  for (const t of telas) {
    try { t.write(': ping\n\n'); } catch (_) {}
  }
}, 25000);
detector.aoMudar(avisarTelas);

// ---------- Notificações do Mercado Livre ----------
app.post('/ml/notificacoes', async (req, res) => {
  res.sendStatus(200); // o ML exige resposta rápida
  try {
    const n = req.body || {};
    if (n.application_id && String(n.application_id) !== String(process.env.ML_CLIENT_ID)) return;
    if (!['orders_v2', 'orders'].includes(n.topic)) return;
    const m = /\/orders\/(\d+)/.exec(n.resource || '');
    if (!m) return;
    const conta = await pool.query('SELECT 1 FROM contas WHERE user_id = $1', [n.user_id]);
    if (!conta.rows[0]) return;
    await detector.processarPedido(n.user_id, m[1]);
  } catch (e) {
    console.error('[notificacao]', e.message);
  }
});

// ---------- Conectar contas (OAuth) ----------
app.get('/contas/conectar', (req, res) => {
  try {
    console.log('[conectar] indo para a autorização do ML');
    const state = crypto.randomBytes(16).toString('hex');
    setCookie(res, 'oauth_state', state, 600);
    res.redirect(ml.urlAutorizacao(state));
  } catch (e) {
    console.error('[conectar]', e);
    res.status(500).send('Erro ao iniciar conexão.');
  }
});

app.get('/ml/callback', async (req, res) => {
  try {
    const { code, state } = req.query;
    const stateCookie = lerCookies(req).oauth_state;
    console.log(`[callback] retorno do ML: code=${code ? 'sim' : 'não'} state=${state ? 'sim' : 'não'} cookie=${stateCookie ? 'sim' : 'não'} confere=${state && state === stateCookie ? 'sim' : 'não'}${req.query.error ? ' erro=' + req.query.error : ''}`);
    if (!code || !state || state !== stateCookie) {
      return res.status(400).send('Autorização inválida ou expirada. Volte ao painel e clique em "Conectar conta" de novo.');
    }
    const t = await ml.trocarCodigo(code);
    const eu = await ml.mlGet(null, '/users/me', t.access_token);
    const jaExistia = (await pool.query('SELECT 1 FROM contas WHERE user_id = $1', [eu.id])).rowCount > 0;
    console.log(`[callback] conta ${eu.nickname} (id ${eu.id}) ${jaExistia ? 'já estava conectada — reconectada' : 'conectada pela primeira vez'}`);
    const expira = new Date(Date.now() + (t.expires_in || 21600) * 1000);
    await pool.query(
      `INSERT INTO contas (user_id, nickname, access_token, refresh_token, expires_at, erro, conectado_em)
       VALUES ($1,$2,$3,$4,$5,NULL, now())
       ON CONFLICT (user_id) DO UPDATE SET nickname = EXCLUDED.nickname, access_token = EXCLUDED.access_token,
         refresh_token = EXCLUDED.refresh_token, expires_at = EXCLUDED.expires_at, erro = NULL`,
      [eu.id, eu.nickname, t.access_token, t.refresh_token, expira]
    );
    await ml.atualizarSeloTurbo(eu.id);
    avisarTelas();
    res.redirect('/?conectada=' + encodeURIComponent(eu.nickname) + (jaExistia ? '&ja=1' : ''));
  } catch (e) {
    console.error('[callback]', e.message);
    res.status(500).send('Não foi possível conectar a conta: ' + e.message);
  }
});

// ---------- API da tela ----------
app.get('/api/estado', async (req, res) => {
  try {
    const [contas, pendentes, hoje, modoTeste] = await Promise.all([
      pool.query('SELECT user_id, nickname, turbo_ativo, erro, conectado_em FROM contas ORDER BY nickname'),
      pool.query('SELECT * FROM alertas WHERE visto_em IS NULL ORDER BY criado_em'),
      pool.query(`SELECT * FROM alertas
        WHERE (criado_em AT TIME ZONE 'America/Sao_Paulo')::date = (now() AT TIME ZONE 'America/Sao_Paulo')::date
        ORDER BY criado_em DESC`),
      getConfig('modo_teste', 'false'),
    ]);
    res.json({
      modoTeste: modoTeste === 'true',
      contas: contas.rows.map((c) => ({ ...c, user_id: String(c.user_id) })),
      pendentes: pendentes.rows,
      hoje: hoje.rows,
    });
  } catch (e) {
    console.error('[estado]', e);
    res.status(500).json({ erro: e.message });
  }
});

app.post('/api/visto/:id', async (req, res) => {
  try {
    await pool.query('UPDATE alertas SET visto_em = now() WHERE id = $1 AND visto_em IS NULL', [req.params.id]);
    avisarTelas();
    res.json({ ok: true });
  } catch (e) {
    console.error('[visto]', e);
    res.status(500).json({ erro: e.message });
  }
});

app.post('/api/visto-todos', async (req, res) => {
  try {
    await pool.query('UPDATE alertas SET visto_em = now() WHERE visto_em IS NULL');
    avisarTelas();
    res.json({ ok: true });
  } catch (e) {
    console.error('[visto-todos]', e);
    res.status(500).json({ erro: e.message });
  }
});

app.post('/api/modo-teste', async (req, res) => {
  try {
    await setConfig('modo_teste', req.body.ativo ? 'true' : 'false');
    avisarTelas();
    res.json({ ok: true });
  } catch (e) {
    console.error('[modo-teste]', e);
    res.status(500).json({ erro: e.message });
  }
});

app.post('/api/contas/:id/desconectar', async (req, res) => {
  try {
    await pool.query('DELETE FROM contas WHERE user_id = $1', [req.params.id]);
    avisarTelas();
    res.json({ ok: true });
  } catch (e) {
    console.error('[desconectar]', e);
    res.status(500).json({ erro: e.message });
  }
});

// Apaga o que sobrou dos testes: alertas Flex (modo teste) e dados de contas já desconectadas.
// Alertas de turbo de verdade não são apagados.
app.post('/api/limpar-testes', async (req, res) => {
  try {
    const a = await pool.query(`DELETE FROM alertas WHERE tipo <> 'turbo'`);
    await pool.query(`DELETE FROM alertas WHERE user_id NOT IN (SELECT user_id FROM contas)`);
    await pool.query(`DELETE FROM pedidos_vistos WHERE user_id NOT IN (SELECT user_id FROM contas)`);
    await pool.query(`DELETE FROM configuracoes WHERE chave LIKE 'amostra_busca_%'
      AND substring(chave from 15) NOT IN (SELECT user_id::text FROM contas)`);
    avisarTelas();
    res.json({ ok: true, alertasApagados: a.rowCount });
  } catch (e) {
    console.error('[limpar-testes]', e);
    res.status(500).json({ erro: e.message });
  }
});

app.post('/api/verificar-agora', async (req, res) => {
  try {
    const contas = await pool.query('SELECT user_id FROM contas WHERE erro IS NULL');
    for (const c of contas.rows) await ml.atualizarSeloTurbo(c.user_id);
    await detector.checarTodasAsContas('longa');
    avisarTelas();
    res.json({ ok: true });
  } catch (e) {
    console.error('[verificar-agora]', e);
    res.status(500).json({ erro: e.message });
  }
});

// ---------- Diagnóstico: o que o ML mandou em cada pedido recente ----------
app.get('/diagnostico', async (req, res) => {
  try {
    const r = await pool.query(`SELECT v.*, c.nickname FROM pedidos_vistos v LEFT JOIN contas c ON c.user_id = v.user_id
      ORDER BY v.verificado_em DESC LIMIT 100`);
    const acerto = await pool.query(`SELECT
        count(*) FILTER (WHERE previsao = 'full' AND logistic_type = 'fulfillment') AS full_certo,
        count(*) FILTER (WHERE previsao = 'full' AND logistic_type IS NOT NULL AND logistic_type <> 'fulfillment') AS full_errado,
        count(*) FILTER (WHERE previsao = 'estoque próprio' AND logistic_type = 'fulfillment') AS proprio_errado,
        count(*) FILTER (WHERE previsao = 'estoque próprio' AND logistic_type IS NOT NULL AND logistic_type <> 'fulfillment') AS proprio_certo,
        count(*) FILTER (WHERE previsao = 'sem dado' AND logistic_type IS NOT NULL) AS sem_dado
      FROM pedidos_vistos`);
    const ac = acerto.rows[0];
    const amostras = await pool.query(`SELECT c.nickname, cfg.valor FROM contas c
      JOIN configuracoes cfg ON cfg.chave = 'amostra_busca_' || c.user_id ORDER BY c.nickname`);
    const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    const linhas = r.rows.map((v) => `<tr><td>${esc(new Date(v.verificado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }))}</td>
      <td>${esc(v.nickname)}</td><td>${esc(v.order_id)}</td><td>${esc(v.status)}</td><td>${esc(v.logistic_type)}</td>
      <td>${esc(v.tags)}</td><td>${esc(v.previsao)}${v.previsao && v.logistic_type
        ? ((v.previsao === 'full') === (v.logistic_type === 'fulfillment') ? ' ✓' : ' <b style="color:#C0392B">✗</b>') : ''}</td>
      <td><b>${esc(v.resultado)}</b></td></tr>`).join('');
    res.send(`<!doctype html><meta charset="utf-8"><title>Diagnóstico</title>
      <style>body{font-family:system-ui,sans-serif;padding:20px}table{border-collapse:collapse;width:100%}
      td,th{border:1px solid #ccc;padding:6px 8px;text-align:left;font-size:14px}th{background:#eee}</style>
      <h1>Últimos pedidos verificados</h1><p><a href="/">Voltar ao painel</a></p>
      <form action="/diagnostico/pedido" style="margin:0 0 14px"><input name="id" placeholder="Buscar pedido ou pacote pelo número" size="28" style="font:inherit;padding:8px 12px"> <button style="font:inherit;padding:8px 12px">Buscar</button></form>
      <p style="background:#f5f5f5;padding:10px 14px;border-radius:8px">
      <b>Previsão de Full (observação, ainda não pula nada)</b> — últimos 7 dias:<br>
      Previu Full e era Full: <b>${ac.full_certo}</b> · Previu Full e <u>não</u> era: <b style="color:#C0392B">${ac.full_errado}</b><br>
      Previu estoque próprio e era: <b>${ac.proprio_certo}</b> · Previu estoque próprio e era Full: <b>${ac.proprio_errado}</b>
      · Sem dado: <b>${ac.sem_dado}</b></p>
      <div style="overflow-x:auto"><table><tr><th>Verificado em</th><th>Conta</th><th>Pedido</th><th>Status</th>
      <th>logistic_type</th><th>tags do envio</th><th>Previsão</th><th>Resultado</th></tr>${linhas}</table></div>
      <h2>Como um pedido vem no resultado da busca</h2>
      <p>Pedido mais recente de cada conta, exatamente como a busca do ML devolve.
      Serve para ver se o tipo de logística já vem aqui (e assim pular o Full sem consultar o envio).</p>
      ${amostras.rows.map((a) => `<details><summary><b>${esc(a.nickname)}</b></summary>
        <pre style="background:#f5f5f5;padding:12px;overflow-x:auto;font-size:13px">${esc(a.valor)}</pre></details>`).join('')
        || '<p>Ainda sem amostra. Ela aparece depois da primeira checagem (até 1 minuto).</p>'}`);
  } catch (e) {
    console.error('[diagnostico]', e);
    res.status(500).send(e.message);
  }
});

async function analisarPedidoAoVivo(pedido, dono, esc, json) {
  let html = '';
  const shipId = pedido.shipping && pedido.shipping.id;
  html += `<p>Conta dona: <b>${esc(pedido.seller && pedido.seller.nickname)}</b> · Criado em ${esc(pedido.date_created)} · Status: <b>${esc(pedido.status)}</b> · Envio: ${esc(shipId)}<br>
    Tags do pedido: ${esc((pedido.tags || []).join(', '))}</p>`;
  if (shipId) {
    try {
      const envio = await ml.mlGet(dono, `/shipments/${shipId}`);
      html += `<p><b>Envio</b> · logistic_type: <b>${esc(envio.logistic_type || (envio.logistic && envio.logistic.type))}</b> · tags: <b>${esc((envio.tags || []).join(', ')) || '(nenhuma)'}</b></p>`;
      html += `<details open><summary>Envio completo (/shipments/${esc(shipId)})</summary>${json(envio)}</details>`;
    } catch (e) {
      html += `<p>Erro ao consultar o envio: ${esc(e.message)}</p>`;
    }
  }
  html += `<details><summary>Pedido completo (/orders/${esc(pedido.id)})</summary>${json(pedido)}</details>`;
  return html;
}

// ---------- Diagnóstico de um pedido específico (busca pelo número) ----------
app.get('/diagnostico/pedido', async (req, res) => {
  const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  const json = (o) => `<pre style="background:#f5f5f5;padding:12px;overflow-x:auto;font-size:13px;white-space:pre-wrap">${esc(JSON.stringify(o, null, 2))}</pre>`;
  const pedidoId = String(req.query.id || '').replace(/\D/g, '');
  let corpo = '';
  try {
    if (pedidoId) {
      const visto = await pool.query(`SELECT v.*, c.nickname FROM pedidos_vistos v LEFT JOIN contas c ON c.user_id = v.user_id WHERE v.order_id = $1`, [pedidoId]);
      const alerta = await pool.query(`SELECT * FROM alertas WHERE order_id = $1`, [pedidoId]);
      const v = visto.rows[0];
      corpo += `<h2>O que o painel registrou</h2>`;
      corpo += v
        ? `<p>Conta: <b>${esc(v.nickname)}</b> · Verificado em ${esc(new Date(v.verificado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }))}<br>
           Status: <b>${esc(v.status)}</b> · logistic_type: <b>${esc(v.logistic_type)}</b> · tags do envio: <b>${esc(v.tags) || '(nenhuma)'}</b><br>
           Previsão: ${esc(v.previsao)} · Resultado: <b>${esc(v.resultado)}</b></p>`
        : `<p><b>Esse pedido nunca passou pelo painel</b> (ou foi verificado há mais de 7 dias).</p>`;
      corpo += alerta.rows[0]
        ? `<p>Alerta criado em ${esc(new Date(alerta.rows[0].criado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }))} · tipo ${esc(alerta.rows[0].tipo)} · ${alerta.rows[0].visto_em ? 'visto em ' + esc(new Date(alerta.rows[0].visto_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })) : '<b>ainda não visto</b>'}</p>`
        : `<p>Nenhum alerta foi criado para esse pedido.</p>`;

      // Consulta ao vivo no ML: tenta a conta registrada; se não houver, tenta todas
      const contas = v ? [{ user_id: v.user_id }] : (await pool.query('SELECT user_id FROM contas WHERE erro IS NULL')).rows;
      let pedido = null, dono = null;
      for (const c of contas) {
        try { pedido = await ml.mlGet(c.user_id, `/orders/${pedidoId}`); dono = c.user_id; break; } catch (_) {}
      }
      corpo += `<h2>O que o Mercado Livre devolve agora</h2>`;
      if (pedido) {
        corpo += await analisarPedidoAoVivo(pedido, dono, esc, json);
      } else {
        // Não é número de pedido: tenta como número de pacote (carrinho)
        const todas = (await pool.query('SELECT user_id FROM contas WHERE erro IS NULL')).rows;
        let pack = null, donoPack = null;
        for (const c of todas) {
          try { pack = await ml.mlGet(c.user_id, `/packs/${pedidoId}`); donoPack = c.user_id; break; } catch (_) {}
        }
        if (!pack) {
          corpo += `<p>Nenhuma das contas conectadas encontrou esse número no ML, nem como pedido nem como pacote. Confira o número.</p>`;
        } else {
          corpo += `<p><b>Esse número é de um pacote (carrinho)</b>, não de um pedido.</p>`;
          const ids = Array.isArray(pack.orders) ? pack.orders.map((o) => o && o.id).filter(Boolean) : [];
          if (!ids.length) {
            corpo += `<p>Não consegui achar a lista de pedidos na resposta. Me mande o bloco abaixo.</p>`;
          }
          for (const oid of ids) {
            corpo += `<hr><h3>Pedido ${esc(oid)} (do pacote)</h3>`;
            const reg = await pool.query(`SELECT resultado, logistic_type, tags, previsao, verificado_em FROM pedidos_vistos WHERE order_id = $1`, [oid]);
            corpo += reg.rows[0]
              ? `<p>No painel: logistic_type <b>${esc(reg.rows[0].logistic_type)}</b> · tags <b>${esc(reg.rows[0].tags) || '(nenhuma)'}</b> · Resultado <b>${esc(reg.rows[0].resultado)}</b> · verificado em ${esc(new Date(reg.rows[0].verificado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }))}</p>`
              : `<p><b>Esse pedido nunca passou pelo painel.</b></p>`;
            const al = await pool.query(`SELECT criado_em, visto_em, tipo FROM alertas WHERE order_id = $1`, [oid]);
            corpo += al.rows[0]
              ? `<p>Alerta criado em ${esc(new Date(al.rows[0].criado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }))} (${esc(al.rows[0].tipo)}) · ${al.rows[0].visto_em ? 'visto' : '<b>ainda não visto</b>'}</p>`
              : `<p>Nenhum alerta criado para esse pedido.</p>`;
            try {
              const ped = await ml.mlGet(donoPack, `/orders/${oid}`);
              corpo += await analisarPedidoAoVivo(ped, donoPack, esc, json);
            } catch (e) {
              corpo += `<p>Erro ao consultar o pedido: ${esc(e.message)}</p>`;
            }
          }
          corpo += `<details><summary>Pacote completo (/packs/${esc(pedidoId)})</summary>${json(pack)}</details>`;
        }
      }
    }
  } catch (e) {
    console.error('[diagnostico-pedido]', e);
    corpo += `<p>Erro: ${esc(e.message)}</p>`;
  }
  res.send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Diagnóstico de pedido</title>
    <style>body{font-family:system-ui,sans-serif;padding:20px;max-width:1100px}input,button{font:inherit;padding:8px 12px}</style>
    <h1>Diagnóstico de um pedido</h1><p><a href="/diagnostico">Voltar ao diagnóstico</a> · <a href="/">Voltar ao painel</a></p>
    <form><input name="id" placeholder="Número do pedido ou do pacote" value="${esc(pedidoId)}" size="24"> <button>Buscar</button></form>${corpo}`);
});

app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- Início ----------
const PORTA = process.env.PORT || 3000;
(async () => {
  try {
    await migrar();
  } catch (e) {
    console.error('[migracao]', e);
  }
  app.listen(PORTA, () => console.log(`Painel turbo rodando na porta ${PORTA}`));

  // Reforço: últimos 30 min a cada minuto; últimas 3 h a cada 15 min
  setInterval(() => detector.checarTodasAsContas('curta').catch((e) => console.error('[checagem curta]', e)), 60 * 1000);
  setInterval(() => detector.checarTodasAsContas('longa').catch((e) => console.error('[checagem longa]', e)), 15 * 60 * 1000);
  setInterval(async () => {
    try {
      const contas = await pool.query('SELECT user_id FROM contas WHERE erro IS NULL');
      for (const c of contas.rows) await ml.atualizarSeloTurbo(c.user_id);
      avisarTelas();
    } catch (e) {
      console.error('[selo-turbo]', e);
    }
  }, 6 * 60 * 60 * 1000);
})();
