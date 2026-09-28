# Painel turbo

Painel que apita quando cai pedido **turbo** em qualquer uma das contas do Mercado Livre conectadas.
Node.js (Express) + PostgreSQL, feito para rodar no Railway.

## Como funciona

1. O ML avisa o painel a cada pedido (notificação do tópico de pedidos).
2. O painel consulta o envio do pedido. Apita quando é **Envios Agora** (tag `proximity` com
   `logistic_type` `cross_docking`, que é o que a loja chama de turbo) ou quando o envio tem a tag `turbo`.
3. Se for turbo, a tela mostra o pedido em tela cheia e toca o bipe até alguém clicar em **Visto**.
4. Reforço, para nenhum pedido passar batido se uma notificação do ML falhar:
   a cada 1 minuto o painel revisa os pedidos dos últimos 30 minutos de cada conta, e a cada 15 minutos
   as últimas 3 horas (pega pagamento atrasado e conta que ficou desconectada). A busca é paginada até
   cobrir a janela inteira; pedidos já decididos (Full incluído) não geram consulta extra.

Pedidos do mesmo carrinho (mesmo envio) apitam uma vez só.
Só apitam pedidos que caíram depois que a conta foi conectada ao painel. Reconectar uma conta
(ex.: acesso expirado) não muda essa data, então turbos que caíram enquanto ela estava desconectada
ainda são pegos pela checagem das últimas 3 horas.

## Passo 1: Railway

1. Suba este código num repositório novo no GitHub.
2. No Railway: New Project → Deploy from GitHub → escolha o repositório.
3. Adicione um banco: New → Database → PostgreSQL.
4. No serviço do painel, em Settings → Networking, gere um domínio público.
   Anote o endereço (ex.: `https://painel-turbo-production.up.railway.app`).

## Passo 2: App no ML Developers

Crie um **app novo** (não reaproveite o do Painel Arello: cada app tem uma única URL de notificações).

- **URI de redirect:** `https://SEU-DOMINIO/ml/callback`
- **URL de notificações:** `https://SEU-DOMINIO/ml/notificacoes`
- **Tópicos:** marque o de pedidos (Orders / `orders_v2`)
- **Escopos:** leitura e acesso offline (para o painel conseguir renovar o acesso sozinho)
- **PKCE:** deixe desligado

Anote o Client ID e o Client Secret.

## Passo 3: Variáveis de ambiente (no serviço do painel, no Railway)

| Variável | Valor |
|---|---|
| `DATABASE_URL` | referência ao Postgres do projeto (`${{Postgres.DATABASE_URL}}`) |
| `PANEL_PASSWORD` | senha para entrar no painel |
| `ML_CLIENT_ID` | Client ID do app |
| `ML_CLIENT_SECRET` | Client Secret do app |
| `APP_BASE_URL` | o domínio do passo 1, sem barra no final |
| `PGSSL` | só se usar a URL pública do banco: `true` |

As tabelas são criadas sozinhas na primeira vez que o painel sobe.

## Passo 4: Testar com as suas contas (Flex)

1. Entre no painel e clique em **Conectar conta do Mercado Livre**.
2. Clique em **Ligar modo teste**: qualquer pedido Flex passa a apitar.
3. Clique em **Testar bipe** para conferir o volume.
4. Espere cair um pedido Flex. Se quiser forçar a checagem, use **Verificar agora**.
5. A tela **Ver diagnóstico** mostra, para cada pedido verificado, o `logistic_type`,
   as tags do envio e o que o painel decidiu. Embaixo, mostra como um pedido vem no resultado
   da busca de cada conta: me mande esse trecho para vermos se dá para pular o Full antes.

## Passo 5: Passar para ela

1. Desligue o modo teste e desconecte as suas contas.
2. Mande o link e a senha.
3. Ela conecta as 7 contas pelo botão **Conectar conta**. Entre uma conta e outra é preciso
   sair do ML e entrar na próxima (ou usar uma janela anônima para cada uma).
4. Cada conta mostra o selo **Turbo ativo** ou **Sem turbo**, lido das preferências de envio do ML.
5. Quando cair o primeiro turbo, confira no diagnóstico se a tag `turbo` apareceu.

## Som sem clicar

O navegador bloqueia som automático. Se aparecer a faixa vermelha, é porque o bipe está bloqueado.
Para liberar de vez:

- **Firefox:** cadeado ao lado do endereço → Permissões → Reprodução automática → Permitir áudio e vídeo.
- **Edge:** Configurações → Cookies e permissões de site → Reprodução automática de mídia → Permitir.
- **Chrome:** criar um atalho com `--autoplay-policy=no-user-gesture-required` no final do campo Destino.

E no computador: suspensão em "Nunca" e o site do painel na lista de sites sempre ativos do navegador.
