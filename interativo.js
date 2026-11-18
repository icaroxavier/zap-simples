// Mensagens interativas de empresas (botões, listas, formulários) e as respostas a elas.
//
// Formatos que chegam:
//  - buttonsMessage          botões simples (legado)
//  - templateMessage         modelo com botões (resposta rápida, link, ligar)
//  - listMessage             lista de opções (legado)
//  - interactiveMessage      formato novo ("native flow"): quick_reply, single_select, cta_url,
//                            cta_call, cta_copy, galaxy_message (formulário/WhatsApp Flow), carrossel
import { normalizeMessageContent, getContentType } from 'baileys';

const json = (s) => { try { return JSON.parse(s || '{}'); } catch { return {}; } };

export const TIPOS_INTERATIVOS = new Set(['buttonsMessage', 'templateMessage', 'listMessage', 'interactiveMessage']);
export const TIPOS_RESPOSTA = new Set(['buttonsResponseMessage', 'templateButtonReplyMessage', 'listResponseMessage', 'interactiveResponseMessage']);

// Botão do formato novo -> opção
function opcaoNativa(b) {
  const p = json(b.buttonParamsJson);
  switch (b.name) {
    case 'quick_reply': return { tipo: 'resposta', id: p.id, texto: p.display_text, formato: 'nativo', nome: b.name };
    case 'cta_url': return { tipo: 'link', texto: p.display_text, url: p.url || p.merchant_url };
    case 'cta_call': return { tipo: 'ligar', texto: p.display_text, telefone: p.phone_number };
    case 'cta_copy': return { tipo: 'copiar', texto: p.display_text, codigo: p.copy_code };
    case 'single_select': return {
      tipo: 'lista', texto: p.title || 'Ver opções', formato: 'nativo', nome: b.name,
      secoes: (p.sections || []).map((s) => ({
        titulo: s.title || null,
        linhas: (s.rows || []).map((r) => ({ id: r.id, titulo: r.title, descricao: r.description || r.header || null })),
      })),
    };
    case 'galaxy_message': return {
      tipo: 'formulario', texto: p.flow_cta || 'Abrir formulário', formato: 'nativo', nome: b.name,
      flowId: p.flow_id || null, flowToken: p.flow_token || null, tela: p.flow_action_payload?.screen || null,
      dadosIniciais: p.flow_action_payload?.data || null,
    };
    default: return { tipo: 'nao_suportado', texto: p.display_text || p.title || b.name, nome: b.name };
  }
}

// Lê uma mensagem interativa. Devolve null se não for interativa.
export function lerInterativo(message) {
  const content = normalizeMessageContent(message);
  const ct = content && getContentType(content);
  if (!TIPOS_INTERATIVOS.has(ct)) return null;
  const c = content[ct] || {};

  if (ct === 'buttonsMessage') {
    return {
      formato: ct,
      cabecalho: c.text || c.documentMessage?.fileName || null,
      texto: c.contentText || '',
      rodape: c.footerText || null,
      opcoes: (c.buttons || []).map((b, i) => (
        b.nativeFlowInfo
          ? { ...opcaoNativa({ name: b.nativeFlowInfo.name, buttonParamsJson: b.nativeFlowInfo.paramsJson }), formato: 'nativo' }
          : { tipo: 'resposta', id: b.buttonId, texto: b.buttonText?.displayText || `opção ${i + 1}`, formato: 'botao' })),
    };
  }

  if (ct === 'templateMessage') {
    const t = c.hydratedTemplate || c.hydratedFourRowTemplate || {};
    if (!t.hydratedButtons && c.interactiveMessageTemplate) return lerInterativo({ interactiveMessage: c.interactiveMessageTemplate });
    return {
      formato: ct,
      cabecalho: t.hydratedTitleText || null,
      texto: t.hydratedContentText || '',
      rodape: t.hydratedFooterText || null,
      opcoes: (t.hydratedButtons || []).map((b) => {
        if (b.quickReplyButton) return { tipo: 'resposta', id: b.quickReplyButton.id, texto: b.quickReplyButton.displayText, indice: b.index, formato: 'modelo' };
        if (b.urlButton) return { tipo: 'link', texto: b.urlButton.displayText, url: b.urlButton.url };
        if (b.callButton) return { tipo: 'ligar', texto: b.callButton.displayText, telefone: b.callButton.phoneNumber };
        return { tipo: 'nao_suportado', texto: 'botão' };
      }),
    };
  }

  if (ct === 'listMessage') {
    return {
      formato: ct,
      cabecalho: c.title || null,
      texto: c.description || '',
      rodape: c.footerText || null,
      opcoes: [{
        tipo: 'lista', texto: c.buttonText || 'Ver opções', formato: 'lista',
        secoes: (c.sections || []).map((s) => ({
          titulo: s.title || null,
          linhas: (s.rows || []).map((r) => ({ id: r.rowId, titulo: r.title, descricao: r.description || null })),
        })),
      }],
    };
  }

  // interactiveMessage
  const nf = c.nativeFlowMessage;
  const out = {
    formato: ct,
    cabecalho: c.header?.title || c.header?.subtitle || null,
    texto: c.body?.text || '',
    rodape: c.footer?.text || null,
    opcoes: (nf?.buttons || []).map(opcaoNativa),
  };
  if (c.carouselMessage?.cards?.length) {
    out.cartoes = c.carouselMessage.cards.map((card) => ({
      cabecalho: card.header?.title || null,
      texto: card.body?.text || '',
      rodape: card.footer?.text || null,
      opcoes: (card.nativeFlowMessage?.buttons || []).map(opcaoNativa),
    }));
  }
  return out;
}

// Texto curto de uma resposta (para prévia e exibição)
export function textoDaResposta(message) {
  const content = normalizeMessageContent(message);
  const ct = content && getContentType(content);
  const c = content?.[ct] || {};
  switch (ct) {
    case 'buttonsResponseMessage': return c.selectedDisplayText || c.selectedButtonId || '';
    case 'templateButtonReplyMessage': return c.selectedDisplayText || c.selectedId || '';
    case 'listResponseMessage': return c.title || c.singleSelectReply?.selectedRowId || '';
    case 'interactiveResponseMessage':
      if (c.nativeFlowResponseMessage?.name === 'galaxy_message') return 'Formulário enviado';
      return c.body?.text || '';
    default: return null;
  }
}

// Monta o conteúdo da resposta a uma opção escolhida.
// escolha: { tipo: 'resposta', id }  |  { tipo: 'lista', id (linha) }  |  { tipo: 'formulario', campos: {...} }
export function montarResposta(message, escolha) {
  const info = lerInterativo(message);
  if (!info) throw Object.assign(new Error('essa mensagem não é interativa'), { status: 400 });
  const todas = [...info.opcoes, ...(info.cartoes || []).flatMap((c) => c.opcoes)];

  if (escolha.tipo === 'resposta') {
    const op = todas.find((o) => o.tipo === 'resposta' && String(o.id) === String(escolha.id));
    if (!op) throw Object.assign(new Error('opção não encontrada nessa mensagem: ' + escolha.id), { status: 400 });
    if (op.formato === 'botao') {
      return { buttonsResponseMessage: { selectedButtonId: op.id, selectedDisplayText: op.texto, type: 1 } };
    }
    if (op.formato === 'modelo') {
      return { templateButtonReplyMessage: { selectedId: op.id, selectedDisplayText: op.texto, selectedIndex: op.indice ?? 0 } };
    }
    return {
      interactiveResponseMessage: {
        body: { text: op.texto, format: 0 },
        nativeFlowResponseMessage: { name: op.nome || 'quick_reply', paramsJson: JSON.stringify({ id: op.id }), version: 3 },
      },
    };
  }

  if (escolha.tipo === 'lista') {
    for (const op of todas.filter((o) => o.tipo === 'lista')) {
      for (const s of op.secoes) {
        const linha = s.linhas.find((l) => String(l.id) === String(escolha.id));
        if (!linha) continue;
        if (op.formato === 'lista') {
          return {
            listResponseMessage: {
              title: linha.titulo, description: linha.descricao || undefined, listType: 1,
              singleSelectReply: { selectedRowId: linha.id },
            },
          };
        }
        return {
          interactiveResponseMessage: {
            body: { text: linha.titulo, format: 0 },
            nativeFlowResponseMessage: { name: op.nome || 'single_select', paramsJson: JSON.stringify({ id: linha.id }), version: 3 },
          },
        };
      }
    }
    throw Object.assign(new Error('linha não encontrada na lista: ' + escolha.id), { status: 400 });
  }

  if (escolha.tipo === 'formulario') {
    const op = todas.find((o) => o.tipo === 'formulario');
    if (!op) throw Object.assign(new Error('essa mensagem não tem formulário'), { status: 400 });
    if (!escolha.campos || typeof escolha.campos !== 'object') throw Object.assign(new Error('informe os campos do formulário'), { status: 400 });
    const params = { ...escolha.campos, flow_token: op.flowToken };
    return {
      interactiveResponseMessage: {
        body: { text: 'Enviado', format: 1 }, // EXTENSIONS_1, como o celular manda
        nativeFlowResponseMessage: { name: 'galaxy_message', paramsJson: JSON.stringify(params), version: 3 },
      },
    };
  }

  throw Object.assign(new Error('tipo de escolha inválido: ' + escolha.tipo), { status: 400 });
}
