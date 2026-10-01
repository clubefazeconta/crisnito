// Decide se um pedido deve apitar e registra o alerta.
const { pool, getConfig, setConfig } = require('./db');
const { mlGet } = require('./ml');

const FINAIS = ['alertado', 'ignorado', 'cancelado', 'anterior à conexão'];
let avisarTela = () => {};

function aoMudar(fn) {
  avisarTela = fn;
}

// Modo observação: prevê Full pelo estoque de origem dos itens, sem consultar o envio.
// Estoque próprio vem com o número da conta no node_id (ex.: BRP750336653...);
// Full vem com código de armazém do ML (ex.: BRSP02). Ainda NÃO é usado para pular pedidos.
function preverLogistica(pedido, userId) {
  const nodes = (pedido.order_items || []).map((i) => i.stock && i.stock.node_id);
  if (!nodes.length || nodes.some((n) => !n)) return 'sem dado';
  return nodes.every((n) => !String(n).includes(String(userId))) ? 'full' : 'estoque próprio';
}

async function registrarVisto(o) {
  await pool.query(
    `INSERT INTO pedidos_vistos (order_id, user_id, status, shipment_id, logistic_type, tags, resultado, previsao, verificado_em)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
     ON CONFLICT (order_id) DO UPDATE SET status = EXCLUDED.status, shipment_id = EXCLUDED.shipment_id,
       logistic_type = EXCLUDED.logistic_type, tags = EXCLUDED.tags, resultado = EXCLUDED.resultado,
       previsao = EXCLUDED.previsao, verificado_em = now()`,
    [o.orderId, o.userId, o.status, o.shipmentId, o.logistic, o.tags, o.resultado, o.previsao || null]
  );
}

async function jaFinalizados(orderIds) {
  if (!orderIds.length) return new Set();
  const r = await pool.query(
    `SELECT order_id FROM pedidos_vistos WHERE order_id = ANY($1::bigint[]) AND resultado = ANY($2::text[])`,
    [orderIds, FINAIS]
  );
  return new Set(r.rows.map((x) => String(x.order_id)));
}

async function processarPedido(userId, orderId) {
  const finais = await jaFinalizados([orderId]);
  if (finais.has(String(orderId))) return;

  const pedido = await mlGet(userId, `/orders/${orderId}`);
  const base = { orderId, userId, status: pedido.status, shipmentId: null, logistic: null, tags: null,
    previsao: preverLogistica(pedido, userId) };

  // Só apita pedidos que caíram depois que a conta foi conectada ao painel
  const c = await pool.query('SELECT conectado_em FROM contas WHERE user_id = $1', [userId]);
  const conectadoEm = c.rows[0] && c.rows[0].conectado_em;
  if (conectadoEm && new Date(pedido.date_created) < new Date(conectadoEm)) {
    return registrarVisto({ ...base, resultado: 'anterior à conexão' });
  }

  if (pedido.status === 'cancelled' || pedido.status === 'invalid') {
    return registrarVisto({ ...base, resultado: 'cancelado' });
  }
  if (pedido.status !== 'paid') {
    // Ainda não pago: verifica de novo na próxima notificação/checagem
    return registrarVisto({ ...base, resultado: 'aguardando pagamento' });
  }

  const shipmentId = pedido.shipping && pedido.shipping.id;
  if (!shipmentId) {
    return registrarVisto({ ...base, resultado: 'aguardando envio' });
  }

  const envio = await mlGet(userId, `/shipments/${shipmentId}`);
  const tags = Array.isArray(envio.tags) ? envio.tags : [];
  const logistic = envio.logistic_type || (envio.logistic && envio.logistic.type) || null;

  // Doc do Turbo: tag "turbo" no envio, com logistic_type "self_service" (mesmo do Flex).
  // A doc geral do Mercado Envios lista "turbo" também como tipo de logística, então aceitamos os dois.
  // Envios Agora (o que a loja chama de "turbo" no dia a dia): tag "proximity" + logistic_type "cross_docking".
  // Confirmado com pedido real (tracking "PMM - Instant Delivery GM", opção "Instant").
  const ehAgora = tags.includes('proximity') && logistic === 'cross_docking';
  const ehTurbo = ehAgora || tags.includes('turbo') || logistic === 'turbo';
  const ehFlex = logistic === 'self_service';
  const modoTeste = (await getConfig('modo_teste', 'false')) === 'true';

  let tipo = null;
  if (ehTurbo) tipo = 'turbo';
  else if (modoTeste && ehFlex) tipo = 'flex';

  const dadosVisto = { ...base, shipmentId, logistic, tags: tags.join(',') };

  if (!tipo) return registrarVisto({ ...dadosVisto, resultado: 'ignorado' });

  const conta = await pool.query('SELECT nickname FROM contas WHERE user_id = $1', [userId]);
  const nickname = conta.rows[0] ? conta.rows[0].nickname : String(userId);
  // Produtos deste pedido (um por linha na tela)
  const itensPedido = (pedido.order_items || []).map((i) => `${i.quantity}x ${i.item && i.item.title}`);
  const packId = pedido.pack_id || null;

  // Um alerta por envio. Carrinho com vários pedidos = mesmo envio: os produtos de cada pedido
  // são juntados no mesmo cartão (itens_por_pedido, chave = número do pedido; repetir não duplica).
  // xmax = 0 indica que a linha acabou de ser criada (primeiro pedido do envio) → só aí apita.
  const ins = await pool.query(
    `INSERT INTO alertas (shipment_id, order_id, user_id, nickname, tipo, itens, pedido_em, pack_id, itens_por_pedido)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
     ON CONFLICT (shipment_id) DO UPDATE SET
       itens_por_pedido = COALESCE(alertas.itens_por_pedido, '{}'::jsonb) || EXCLUDED.itens_por_pedido,
       pack_id = COALESCE(alertas.pack_id, EXCLUDED.pack_id)
     RETURNING id, (xmax = 0) AS novo`,
    [shipmentId, orderId, userId, nickname, tipo, JSON.stringify(itensPedido), pedido.date_created || null,
      packId, JSON.stringify({ [String(orderId)]: itensPedido })]
  );
  await registrarVisto({ ...dadosVisto, resultado: 'alertado' });
  if (ins.rows[0] && ins.rows[0].novo) {
    console.log(`[alerta] ${tipo} conta=${nickname} pedido=${orderId}${packId ? ' pacote=' + packId : ''}`);
  } else {
    console.log(`[alerta] produtos do pedido ${orderId} juntados ao envio ${shipmentId}`);
  }
  avisarTela();
}

// Reforço caso alguma notificação do ML falhe.
// Pagina os pedidos mais recentes de cada conta até cobrir a janela pedida.
// Pedidos já decididos custam só a busca da página (nenhuma consulta extra).
const TAM_PAGINA = 50;
const MAX_PAGINAS = 30; // trava de segurança
const rodando = { curta: false, longa: false };

async function guardarAmostra(userId, pedido) {
  try {
    const amostra = JSON.stringify(pedido, null, 2).slice(0, 8000);
    await setConfig(`amostra_busca_${userId}`, amostra);
  } catch (e) {
    console.error('[amostra]', e.message);
  }
}

async function checarConta(userId, conectadoEm, janelaMin) {
  // Janela pedida, mas nunca antes da conexão da conta
  const limite = Math.max(Date.now() - janelaMin * 60 * 1000, new Date(conectadoEm || 0).getTime());
  let offset = 0;
  for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
    const busca = await mlGet(
      userId,
      `/orders/search?seller=${userId}&sort=date_desc&limit=${TAM_PAGINA}&offset=${offset}`
    );
    const resultados = busca.results || [];
    if (pagina === 0 && resultados[0]) await guardarAmostra(userId, resultados[0]);

    const naJanela = resultados.filter((o) => new Date(o.date_created).getTime() >= limite);
    const pagos = naJanela.filter((o) => o.status === 'paid');
    const finais = await jaFinalizados(pagos.map((o) => o.id));
    for (const o of pagos) {
      if (finais.has(String(o.id))) continue;
      try {
        await processarPedido(userId, o.id);
      } catch (e) {
        console.error(`[checagem] pedido ${o.id}:`, e.message);
      }
    }

    // Para quando a página acabou ou já passou do começo da janela
    if (resultados.length < TAM_PAGINA || naJanela.length < resultados.length) return;
    offset += TAM_PAGINA;
  }
  console.warn(`[checagem] conta ${userId}: atingiu ${MAX_PAGINAS} páginas sem cobrir a janela de ${janelaMin} min`);
}

async function checarTodasAsContas(tipo = 'curta') {
  if (rodando[tipo]) return;
  rodando[tipo] = true;
  const janelaMin = tipo === 'longa' ? 180 : 30;
  try {
    const contas = await pool.query(`SELECT user_id, conectado_em FROM contas WHERE erro IS NULL`);
    for (const { user_id: userId, conectado_em: conectadoEm } of contas.rows) {
      try {
        await checarConta(userId, conectadoEm, janelaMin);
      } catch (e) {
        console.error(`[checagem ${tipo}] conta ${userId}:`, e.message);
      }
    }
    if (tipo === 'longa') {
      await pool.query(`DELETE FROM pedidos_vistos WHERE verificado_em < now() - interval '7 days'`);
    }
  } finally {
    rodando[tipo] = false;
  }
}

module.exports = { processarPedido, checarTodasAsContas, aoMudar };
